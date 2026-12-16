package specreview

import (
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const maxPacketFileBytes = 8 << 20 // 8 MiB per reviewed document

// PlanTicket is the minimal subset of a plan.json ticket inspected during Stage 3.
type PlanTicket struct {
	IDRef         string   `json:"id_ref"`
	Title         string   `json:"title"`
	DoD           string   `json:"dod"`
	AllowedPaths  []string `json:"allowed_paths"`
	SecurityAudit bool     `json:"security_audit"`
}

// PlanDoc is the minimal subset of plan.json inspected during Stage 3.
type PlanDoc struct {
	PlanID      string       `json:"plan_id"`
	Project     string       `json:"project"`
	Profile     string       `json:"profile"`
	SpecPath    string       `json:"spec_path"`
	TicketsPath string       `json:"tickets_path"`
	Tickets     []PlanTicket `json:"tickets"`
}

// Packet holds the single-read verified bytes and digests of the reviewed documents.
type Packet struct {
	Project        string
	SpecPath       string
	PlanPath       string
	TicketsPath    string
	Profile        string
	SpecBytes      []byte
	PlanBytes      []byte
	TicketsBytes   []byte
	SpecSHA256     string
	PlanSHA256     string
	TicketsSHA256  string
	ManifestSHA256 string
	Plan           PlanDoc
}

// ReadPacket reads spec, plan, and optional tickets exactly once into memory from
// the enrolled repository, verifying clean repo-relative paths and symlink confinement.
func ReadPacket(repo, project, specPath, planPath, ticketsPath string) (Packet, error) {
	realRepo, err := filepath.EvalSymlinks(repo)
	if err != nil || !filepath.IsAbs(realRepo) {
		return Packet{}, fault.New("REPO_INVALID", "Enrolled repository path must exist and be absolute")
	}
	cleanSpec, ok := book.CleanRepoRelPath(specPath)
	if !ok {
		return Packet{}, fault.New("SPEC_PATH_INVALID", "Spec path must be a clean repo-relative path")
	}
	cleanPlan, ok := book.CleanRepoRelPath(planPath)
	if !ok {
		return Packet{}, fault.New("PLAN_PATH_INVALID", "Plan path must be a clean repo-relative path")
	}
	cleanTickets := ""
	if strings.TrimSpace(ticketsPath) != "" {
		c, ok := book.CleanRepoRelPath(ticketsPath)
		if !ok {
			return Packet{}, fault.New("TICKETS_PATH_INVALID", "Tickets path must be a clean repo-relative path")
		}
		cleanTickets = c
	}

	specBytes, err := readRepoFile(realRepo, cleanSpec, "SPEC_READ")
	if err != nil {
		return Packet{}, err
	}
	planBytes, err := readRepoFile(realRepo, cleanPlan, "PLAN_READ")
	if err != nil {
		return Packet{}, err
	}
	var ticketsBytes []byte
	var ticketsSHA string
	if cleanTickets != "" {
		ticketsBytes, err = readRepoFile(realRepo, cleanTickets, "TICKETS_READ")
		if err != nil {
			return Packet{}, err
		}
		ticketsSHA = sha256Hex(ticketsBytes)
	}

	if _, ok := strict.Object(planBytes); !ok {
		return Packet{}, fault.New("PLAN_JSON", "Plan file must be a valid unambiguous JSON object")
	}
	var plan PlanDoc
	if err := json.Unmarshal(planBytes, &plan); err != nil {
		return Packet{}, fault.New("PLAN_JSON", "Failed to decode plan JSON")
	}
	if plan.Project != "" && plan.Project != project {
		return Packet{}, fault.New("PLAN_PROJECT_MISMATCH", "Plan project does not match --project")
	}
	profile := strings.TrimSpace(plan.Profile)
	if profile == "" {
		profile = book.ProfileFeature
	}
	if !book.ValidProfile(profile) {
		return Packet{}, fault.New("PLAN_PROFILE", "Plan profile must be quick, feature, hardened, or research")
	}

	pkt := Packet{
		Project:       project,
		SpecPath:      cleanSpec,
		PlanPath:      cleanPlan,
		TicketsPath:   cleanTickets,
		Profile:       profile,
		SpecBytes:     specBytes,
		PlanBytes:     planBytes,
		TicketsBytes:  ticketsBytes,
		SpecSHA256:    sha256Hex(specBytes),
		PlanSHA256:    sha256Hex(planBytes),
		TicketsSHA256: ticketsSHA,
		Plan:          plan,
	}
	pkt.ManifestSHA256 = ComputeManifestSHA256(
		pkt.Project,
		pkt.SpecPath,
		pkt.PlanPath,
		pkt.TicketsPath,
		pkt.Profile,
		pkt.SpecBytes,
		pkt.PlanBytes,
		pkt.TicketsBytes,
	)
	return pkt, nil
}

func readRepoFile(realRepo, relPath, code string) ([]byte, error) {
	joined := filepath.Join(realRepo, filepath.FromSlash(relPath))
	resolved, err := filepath.EvalSymlinks(joined)
	if err != nil {
		return nil, fault.New(code, "Reviewed document is missing or unreadable")
	}
	rel, err := filepath.Rel(realRepo, resolved)
	if err != nil || !filepath.IsLocal(rel) || rel == "." || strings.HasPrefix(rel, ".git"+string(os.PathSeparator)) || rel == ".git" {
		return nil, fault.New(code, "Reviewed document escapes enrolled repository")
	}
	f, err := os.OpenFile(resolved, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fault.New(code, "Failed to open reviewed document")
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() <= 0 || fi.Size() > maxPacketFileBytes {
		return nil, fault.New(code, "Reviewed document must be a non-empty regular file within size limits")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxPacketFileBytes+1))
	if err != nil || int64(len(raw)) != fi.Size() {
		return nil, fault.New(code, "Reviewed document changed during read")
	}
	return raw, nil
}

// ComputeManifestSHA256 computes the canonical length-prefixed SHA-256 digest over
// (project, spec_path, plan_path, tickets_path, profile, spec_bytes, plan_bytes, tickets_bytes).
func ComputeManifestSHA256(project, specPath, planPath, ticketsPath, profile string, specBytes, planBytes, ticketsBytes []byte) string {
	h := sha256.New()
	writeField := func(label string, b []byte) {
		fmt.Fprintf(h, "%s=%d:", label, len(b))
		_, _ = h.Write(b)
		_, _ = h.Write([]byte{'\n'})
	}
	writeField("project", []byte(project))
	writeField("spec_path", []byte(specPath))
	writeField("plan_path", []byte(planPath))
	writeField("tickets_path", []byte(ticketsPath))
	writeField("profile", []byte(profile))
	writeField("spec_bytes", specBytes)
	writeField("plan_bytes", planBytes)
	writeField("tickets_bytes", ticketsBytes)
	return fmt.Sprintf("%x", h.Sum(nil))
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return fmt.Sprintf("%x", sum)
}

var d88KeywordRe = regexp.MustCompile(`(?i)\b(red-team|prompt-injection|exploit|ssrf|privilege-escalation|secret-exfiltration|cve|sandbox-escape)\b`)

func isSecuritySurfacePath(p string) bool {
	c := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(p)), "./")
	switch {
	case c == "ops/bin/pi-codex" || strings.HasPrefix(c, "ops/bin/pi-codex/"):
		return true
	case strings.HasPrefix(c, "v3/internal/runtime/sandbox"):
		return true
	case strings.HasPrefix(c, "v3/internal/runtime/bwrap"):
		return true
	case c == "v3/internal/bridge" || strings.HasPrefix(c, "v3/internal/bridge/"):
		return true
	case c == "internal/sync" || strings.HasPrefix(c, "internal/sync/"):
		return true
	case strings.HasPrefix(c, "scripts/landlock"):
		return true
	default:
		return false
	}
}

// IsSecurityAudit runs the deterministic D-88 classifier over the entire review packet
// (spec + plan + tickets + profile + ticket security_audit flags + allowed_paths).
func IsSecurityAudit(pkt Packet) bool {
	if pkt.Profile == book.ProfileHardened {
		return true
	}
	for _, t := range pkt.Plan.Tickets {
		if t.SecurityAudit {
			return true
		}
		if d88KeywordRe.MatchString(t.Title) || d88KeywordRe.MatchString(t.DoD) {
			return true
		}
		for _, ap := range t.AllowedPaths {
			if isSecuritySurfacePath(ap) {
				return true
			}
		}
	}
	if d88KeywordRe.Match(pkt.SpecBytes) || d88KeywordRe.Match(pkt.PlanBytes) || d88KeywordRe.Match(pkt.TicketsBytes) {
		return true
	}
	return false
}

// DefaultStoreDir returns the permanent private spec-reviews store root outside /tmp (D-63).
func DefaultStoreDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", fault.New("STORE_DIR", "Cannot resolve user home directory for spec-reviews store")
	}
	return filepath.Join(home, ".local", "state", "df3-live", "spec-reviews"), nil
}

// ValidateStoreDir ensures the permanent spec-reviews store resides outside /tmp (D-63).
func ValidateStoreDir(dir string, allowTempForTest bool) (string, error) {
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		return "", fault.New("STORE_DIR", "Spec-reviews store directory must be an absolute path")
	}
	clean := filepath.Clean(dir)
	if !allowTempForTest {
		if clean == "/tmp" || strings.HasPrefix(clean, "/tmp/") || clean == "/var/tmp" || strings.HasPrefix(clean, "/var/tmp/") {
			return "", fault.New("STORE_DIR_TMP", "Permanent spec-reviews store must reside outside /tmp (D-63)")
		}
	}
	return clean, nil
}

// StoredArtifacts describes the permanent 0600 report and immutable snapshots written to disk.
type StoredArtifacts struct {
	ReportRelPath  string
	ReportAbsPath  string
	ReportSHA256   string
	SpecSnapPath   string
	PlanSnapPath   string
	TicketSnapPath string
}

// WriteArtifacts persists the 0600 JSON report and immutable reviewed snapshots from
// single-read memory bytes under <storeDir>/<project>/<caseID>/round-<round>/.
func WriteArtifacts(storeDir string, allowTempForTest bool, pkt Packet, caseID string, round int, reportPayload []byte) (StoredArtifacts, error) {
	cleanStore, err := ValidateStoreDir(storeDir, allowTempForTest)
	if err != nil {
		return StoredArtifacts{}, err
	}
	roundDirRel := filepath.ToSlash(filepath.Join(pkt.Project, caseID, fmt.Sprintf("round-%d", round)))
	roundDirAbs := filepath.Join(cleanStore, filepath.FromSlash(roundDirRel))
	if err := os.MkdirAll(roundDirAbs, 0700); err != nil {
		return StoredArtifacts{}, fault.Wrap("STORE_MKDIR", "Failed to create private spec-reviews directory", err)
	}
	if err := os.Chmod(roundDirAbs, 0700); err != nil {
		return StoredArtifacts{}, fault.Wrap("STORE_CHMOD", "Failed to set 0700 permissions on spec-reviews directory", err)
	}

	reportRel := roundDirRel + "/report.json"
	if _, ok := book.CleanRepoRelPath(reportRel); !ok {
		return StoredArtifacts{}, fault.New("STORE_PATH", "Invalid report relative path")
	}
	reportAbs := filepath.Join(roundDirAbs, "report.json")
	if err := writeAtomic0600(reportAbs, reportPayload); err != nil {
		return StoredArtifacts{}, fault.Wrap("STORE_WRITE", "Failed to write permanent spec review report", err)
	}

	specSnap := filepath.Join(roundDirAbs, "spec.snapshot")
	if err := writeAtomic0600(specSnap, pkt.SpecBytes); err != nil {
		return StoredArtifacts{}, fault.Wrap("STORE_WRITE", "Failed to write spec snapshot", err)
	}
	planSnap := filepath.Join(roundDirAbs, "plan.snapshot")
	if err := writeAtomic0600(planSnap, pkt.PlanBytes); err != nil {
		return StoredArtifacts{}, fault.Wrap("STORE_WRITE", "Failed to write plan snapshot", err)
	}
	ticketSnap := ""
	if pkt.TicketsPath != "" {
		ticketSnap = filepath.Join(roundDirAbs, "tickets.snapshot")
		if err := writeAtomic0600(ticketSnap, pkt.TicketsBytes); err != nil {
			return StoredArtifacts{}, fault.Wrap("STORE_WRITE", "Failed to write tickets snapshot", err)
		}
	}

	return StoredArtifacts{
		ReportRelPath:  reportRel,
		ReportAbsPath:  reportAbs,
		ReportSHA256:   sha256Hex(reportPayload),
		SpecSnapPath:   specSnap,
		PlanSnapPath:   planSnap,
		TicketSnapPath: ticketSnap,
	}, nil
}

func writeAtomic0600(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".sr-*")
	if err != nil {
		return err
	}
	tmpName := f.Name()
	defer os.Remove(tmpName)
	if err := f.Chmod(0600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, 0600); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
