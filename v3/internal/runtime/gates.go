package runtime

import (
	"bufio"
	"bytes"
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"io"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var objectID = regexp.MustCompile("^[0-9a-f]{40}$")

// The added-line marker is not a country code. Review packets must still
// scan removed lines and context, since the reviewer receives both.
func SensitiveDiff(diff string) bool {
	for line := range strings.Lines(diff) {
		if book.Sensitive(strings.TrimPrefix(line, "+")) {
			return true
		}
	}
	return false
}

func validPath(name string) bool {
	if !filepath.IsLocal(name) || filepath.Clean(name) != name || !book.Clean(name) || strings.ContainsAny(name, "\r\n\t\\") {
		return false
	}
	for _, p := range strings.Split(strings.ToLower(name), "/") {
		if p == ".git" || p == ".ssh" || p == ".env" || strings.HasPrefix(p, ".env.") && p != ".env.example" || p == ".netrc" {
			return false
		}
	}
	return true
}

// Scan added lines, including commits later reverted. Deleting a previously
// unsafe line is allowed. Neither a diff nor a repository is buffered here.
func Inspect(tree, base, sha string) error {
	if !objectID.MatchString(base) || !objectID.MatchString(sha) || !Clean(tree, sha) {
		return fault.New("DIRTY_TREE", "Commit intended changes, move scratch files outside the worktree and supply git rev-parse HEAD")
	}
	if !WithinScope(tree, base, sha, nil) {
		return fault.New("UNSAFE_PATH", "Remove special files, symlinks or private paths from the delta")
	}
	if base == sha {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	span := base + ".." + sha
	if err := scanMessages(ctx, tree, span); err != nil {
		return err
	}
	// Diff output is a distinct stream. Never infer message boundaries
	// from arbitrary text such as a header-looking line in a commit.
	cmd := gitCommand(ctx, tree, "log", "--format=", "--no-color", "--no-show-signature",
		"--no-ext-diff", "--no-textconv", "--no-renames", "--diff-merges=first-parent",
		"--output-indicator-new=+", "-p", "-U0", span, "--")
	return scanGit(cmd, cancel, func(out *bufio.Reader) error {
		return scanLines(out, true)
	})
}

func scanGit(cmd *exec.Cmd, cancel context.CancelFunc, read func(*bufio.Reader) error) error {
	out, err := cmd.StdoutPipe()
	if err != nil || startGit(cmd) != nil {
		return fault.New("HYGIENE_GIT", "Cannot inspect the candidate history")
	}
	err = read(bufio.NewReader(out))
	if err != nil {
		cancel()
	}
	wait := cmd.Wait()
	if err != nil {
		return err
	}
	if wait != nil {
		return fault.New("HYGIENE_INCOMPLETE", "Git history scan failed or timed out")
	}
	return nil
}

// cat-file --batch returns the original object bytes. A pretty-printed
// log can silently transcode a message using local or per-commit encodings.
// Only object IDs are buffered. Check the type, length and record separator
// of every object before advancing to the next one.
func scanMessages(parent context.Context, tree, span string) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	invalid := fault.New("HYGIENE_COMMIT", "Cannot read complete Git commit objects for the candidate range")
	ids, err := gitOutput(gitCommand(ctx, tree, "rev-list", span, "--"))
	if err != nil || len(ids) == 0 {
		return invalid
	}
	cmd := gitCommand(ctx, tree, "cat-file", "--batch")
	cmd.Stdin = bytes.NewReader(ids)
	return scanGit(cmd, cancel, func(out *bufio.Reader) error {
		for raw := range bytes.Lines(ids) {
			id := strings.TrimSuffix(string(raw), "\n")
			line, err := out.ReadString('\n')
			size, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), id+" commit ")
			n, parse := strconv.ParseInt(size, 10, 64)
			if !objectID.MatchString(id) || err != nil || !ok || parse != nil || n <= 0 {
				return invalid
			}
			obj := &io.LimitedReader{R: out, N: n}
			if err := scanLines(obj, false); err != nil {
				return err
			}
			if sep, e := out.ReadByte(); obj.N != 0 || e != nil || sep != '\n' {
				return invalid
			}
		}
		if _, err := out.ReadByte(); err != io.EOF {
			return invalid
		}
		return nil
	})
}

func scanLines(out io.Reader, patch bool) error {
	scan := bufio.NewScanner(out)
	scan.Buffer(make([]byte, 64<<10), 64<<20)
	header, unsupported := !patch, false
	for scan.Scan() {
		s := scan.Text()
		if header {
			if encoding, ok := strings.CutPrefix(s, "encoding "); ok && !strings.EqualFold(encoding, "UTF-8") && !strings.EqualFold(encoding, "UTF8") {
				unsupported = true
			}
			header = s != ""
			continue
		}
		if patch && strings.HasPrefix(s, "Binary files ") {
			return fault.New("HYGIENE_BINARY", "Move binary artifacts outside Git or enroll an audited artifact hook")
		}
		if patch {
			var added bool
			if s, added = strings.CutPrefix(s, "+"); !added {
				continue
			}
		}
		if book.Sensitive(s) {
			return fault.New("HYGIENE_PRIVATE", "Remove credentials or personal data from committed changes before submitting")
		}
		if retiredModel.MatchString(s) {
			return fault.New("HYGIENE_MODEL", "Remove references to retired model families")
		}
		if !patch && (!utf8.ValidString(s) || strings.ContainsRune(s, 0)) {
			unsupported = true
		}
	}
	if header || scan.Err() != nil {
		return fault.New("HYGIENE_INCOMPLETE", "Git history scan failed or timed out")
	}
	if unsupported {
		return fault.New("HYGIENE_ENCODING", "Use plain UTF-8 for new Git commit messages")
	}
	return nil
}

func (j Job) CheckHead(sha string) (string, error) {
	return j.checkHead(sha, false)
}

func (j Job) checkReceipt(r Result) (string, error) {
	// A rate limit acknowledges no candidate. Keep the assigned HEAD,
	// branch and base bound even if the worker left edits in progress.
	partial := r.Verdict == "LIMIT" && j.Role == "worker" && !j.ReadOnly && r.SHA == j.SHA
	return j.checkHead(r.SHA, partial)
}

func (j Job) checkHead(sha string, partial bool) (string, error) {
	if !objectID.MatchString(sha) || !objectID.MatchString(j.SHA) || !atHead(j.Tree, sha) || !partial && !cleanStatus(j.Tree) {
		return "", fault.New("DIRTY_TREE", "Use git status --short, commit intended changes, remove scratch files and submit the full current HEAD")
	}
	if j.ReadOnly && sha != j.SHA {
		return "", fault.New("READ_ONLY", "Restore the original HEAD and keep a clean checkout")
	}
	if j.Branch != "" {
		ref, err := Git(j.Tree, "symbolic-ref", "--quiet", "HEAD")
		if err != nil || ref != "refs/heads/"+j.Branch {
			return "", fault.New("BRANCH_CHANGED", "Return to the assigned df3 task branch")
		}
	}
	if j.Main != "" && j.BaseBranch != "" {
		main, err := Git(j.Tree, "rev-parse", "refs/heads/"+j.BaseBranch)
		if err != nil || main != j.Main {
			return "", fault.New("BASE_MOVED", "Base branch advanced during this run. Refresh the task before retrying")
		}
	}
	if j.ReadOnly || partial {
		return "", nil
	}
	if _, err := Git(j.Tree, "merge-base", "--is-ancestor", j.SHA, sha); err != nil {
		return "", err
	}
	base := j.Main
	if base == "" {
		base = j.SHA
	}
	if !objectID.MatchString(base) {
		return "", fault.New("INVALID_BASE", "Pin a valid base commit")
	}
	merged, err := Git(j.Tree, "merge-tree", "--write-tree", base, sha)
	if err != nil {
		return "", err
	}
	tree, err := Git(j.Tree, "rev-parse", sha+"^{tree}")
	if err != nil || tree != merged {
		return "", fault.New("BASE_NOT_MERGED", "Merge the assigned base, run the checks and submit again")
	}
	if err := Inspect(j.Tree, base, sha); err != nil {
		return "", err
	}
	if !WithinScope(j.Tree, j.SHA, sha, j.Scope) {
		if j.ScopeMode == "warn" {
			return "SCOPE_WARNING · Edits outside the preferred paths", nil
		}
		return "", fault.New("SCOPE_STRICT", "Move out-of-scope changes out of the candidate. Run df3 context for the allowed paths")
	}
	return "", nil
}

// TrivialDocsOrConfigOnly reports whether every changed file in base..sha is a
// non-executable documentation or trivial non-security config file eligible for
// optional L2 skip under the quick profile (never for published releases).
func TrivialDocsOrConfigOnly(tree, base, sha string) bool {
	if !objectID.MatchString(base) || !objectID.MatchString(sha) {
		return false
	}
	if base == sha {
		return true
	}
	raw, err := Git(tree, "diff", "--raw", "-z", "--no-renames", base, sha)
	if err != nil || raw == "" {
		return false
	}
	parts := bytes.Split([]byte(raw), []byte{0})
	if len(parts) < 3 || len(parts)%2 == 0 || len(parts[len(parts)-1]) != 0 {
		return false
	}
	for i := 0; i < len(parts)-1; i += 2 {
		name := string(parts[i+1])
		if !isTrivialDocOrConfigPath(name) {
			return false
		}
	}
	return true
}

func isTrivialDocOrConfigPath(name string) bool {
	if !validPath(name) {
		return false
	}
	lower := strings.ToLower(name)
	base := strings.ToLower(filepath.Base(name))
	// Reject build, CI, dependency, security, systemd, and ops files outright.
	for _, blockedPrefix := range []string{".github/", "ops/", "deploy/", "systemd/"} {
		if strings.HasPrefix(lower, blockedPrefix) {
			return false
		}
	}
	for _, blockedBase := range []string{
		"policy.json", "makefile", "dockerfile", "cloudbuild.yaml", "cloudbuild.yml",
		"package.json", "package-lock.json", "go.mod", "go.sum", "cargo.toml", "cargo.lock",
		"pyproject.toml", "uv.lock", "requirements.txt", "tsconfig.json",
	} {
		if base == blockedBase {
			return false
		}
	}
	for _, docBase := range []string{"readme", "readme.md", "changelog", "changelog.md", "license", "license.md", ".editorconfig", ".gitignore"} {
		if base == docBase {
			return true
		}
	}
	ext := strings.ToLower(filepath.Ext(base))
	switch ext {
	case ".md", ".txt", ".rst", ".ini", ".cfg", ".conf", ".json", ".yaml", ".yml", ".toml":
		return true
	default:
		return false
	}
}
