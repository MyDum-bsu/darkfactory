package engine

import (
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/runtime"
	"df3/internal/verify"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func (e *Engine) checks() []verify.File {
	fs := append([]verify.File(nil), e.Files...)
	if e.L1Cmd != "" {
		fs = append(fs, verify.File{Kind: "l1_cmd", Path: "L1"})
	}
	if e.L3Cmd != "" {
		fs = append(fs, verify.File{Kind: "l3_cmd", Path: "L3"})
	}
	return fs
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// verifyCommand returns a concrete mechanical L1 verification command suitable
// for agy-persist (--verify / persist_arm) derived from l1_cmd or configured files.
func (e *Engine) verifyCommand() string {
	if cmd := strings.TrimSpace(e.L1Cmd); cmd != "" {
		return cmd
	}
	if len(e.Files) == 0 {
		return ""
	}
	var parts []string
	goAdded := false
	for _, f := range e.Files {
		switch f.Kind {
		case "go":
			if !goAdded {
				parts = append(parts, "go test ./...")
				goAdded = true
			}
		case "node":
			parts = append(parts, "node --test "+shellSingleQuote(f.Path))
		case "pytest":
			parts = append(parts, "pytest -q "+shellSingleQuote(f.Path))
		case "playwright":
			parts = append(parts, "npx playwright test "+shellSingleQuote(f.Path))
		}
	}
	return strings.Join(parts, " && ")
}

func (e *Engine) checkJob(j *runtime.Job, f verify.File) error {
	j.CheckTimeout = e.CheckSeconds
	switch f.Kind {
	case "l1_cmd":
		j.Args = []string{"command", e.L1Cmd}
	case "l3_cmd":
		j.Args = []string{"command", e.L3Cmd}
		if e.Artifacts != "" {
			j.Artifacts = filepath.Join(e.Artifacts, j.ID)
		}
	default:
		var err error
		j.Args, err = f.Args(j.Tree)
		if err != nil {
			return fault.New("L1_FILE", "Check test kind, file path and test discovery for "+f.Path)
		}
	}
	return nil
}

func allowedPreview(base, raw string) bool {
	if base == "" || raw == "" || !book.Clean(raw) || len(raw) > 700 {
		return false
	}
	a, err := url.Parse(base)
	b, other := url.Parse(raw)
	if err != nil || other != nil || a.Host == "" || a.Host != b.Host || a.Scheme != "https" || b.Scheme != a.Scheme {
		return false
	}
	for _, u := range []*url.URL{a, b} {
		if u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery || u.RawPath != "" || strings.Contains(u.Path, "..") || strings.ContainsAny(u.Path, "\\ \t\n") {
			return false
		}
	}
	return a.Path == b.Path || strings.HasPrefix(b.Path, strings.TrimRight(a.Path, "/")+"/")
}

func dedupPreviewLinks(urls []string) []string {
	out := make([]string, 0, len(urls))
	seen := make(map[string]struct{}, len(urls))
	for _, u := range urls {
		if _, ok := seen[u]; ok {
			continue
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	return out
}

func samePreviewSet(a, b []string) bool {
	setA := make(map[string]struct{}, len(a))
	for _, u := range a {
		setA[u] = struct{}{}
	}
	setB := make(map[string]struct{}, len(b))
	for _, u := range b {
		setB[u] = struct{}{}
	}
	if len(setA) != len(setB) {
		return false
	}
	for u := range setA {
		if _, ok := setB[u]; !ok {
			return false
		}
	}
	return true
}

func previews(dir, base, id, output string) (string, error) {
	var primaryLinks, legacyLinks []string
	for _, line := range strings.Split(output, "\n") {
		if raw, ok := strings.CutPrefix(line, "DF_PREVIEW="); ok {
			if !allowedPreview(base, raw) || len(primaryLinks) >= 2 {
				return "", fault.New("L3_URL", "Use a preview URL under the configured HTTPS preview_base without credentials or query parameters")
			}
			primaryLinks = append(primaryLinks, raw)
		} else if raw, ok := strings.CutPrefix(line, "DF3_PREVIEW="); ok {
			if !allowedPreview(base, raw) || len(legacyLinks) >= 2 {
				return "", fault.New("L3_URL", "Use a preview URL under the configured HTTPS preview_base without credentials or query parameters")
			}
			legacyLinks = append(legacyLinks, raw)
		}
	}
	var links []string
	switch {
	case len(primaryLinks) > 0 && len(legacyLinks) > 0:
		if !samePreviewSet(primaryLinks, legacyLinks) {
			return "", fault.New("L3_OUTPUT", "Conflicting DF_PREVIEW and DF3_PREVIEW URLs")
		}
		links = dedupPreviewLinks(primaryLinks)
	case len(primaryLinks) > 0:
		links = dedupPreviewLinks(primaryLinks)
	case len(legacyLinks) > 0:
		links = dedupPreviewLinks(legacyLinks)
	}
	if dir != "" {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return "", fault.New("L3_OUTPUT", "Write screenshots to DF_ARTIFACTS")
		}
		for _, entry := range entries {
			name := entry.Name()
			if name != "desktop.png" && name != "mobile.png" && name != "desktop.jpg" && name != "mobile.jpg" {
				return "", fault.New("L3_FILE", "Use desktop.png or mobile.png (JPEG is also supported)")
			}
			info, err := entry.Info()
			if err != nil || !info.Mode().IsRegular() || info.Size() > 16<<20 {
				return "", fault.New("L3_FILE", "Use regular images smaller than 16 MiB")
			}
			f, err := os.Open(filepath.Join(dir, name))
			if err != nil {
				return "", fault.New("L3_FILE", "Check screenshot readability")
			}
			cfg, format, err := image.DecodeConfig(io.LimitReader(f, 1<<20))
			f.Close()
			if err != nil || (format == "png") != strings.HasSuffix(name, ".png") || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 16384 || cfg.Height > 16384 {
				return "", fault.New("L3_IMAGE", "Invalid screenshot dimensions or format")
			}
			link := id + "/" + name
			if base != "" {
				link = strings.TrimRight(base, "/") + "/" + link
			}
			links = append(links, link)
		}
	}
	if (dir != "" || base != "") && len(links) == 0 {
		return "", fault.New("L3_MISSING", "Configured preview produced no screenshots or DF_PREVIEW URL")
	}
	return strings.Join(links, " · "), nil
}
func (e *Engine) checkResult(j runtime.Job, file verify.File, result runtime.Result) (book.Check, string) {
	if file.Kind != "l1_cmd" && file.Kind != "l3_cmd" {
		f := verify.Parse(file.Kind, []byte(result.Output))
		f.Failure = fault.Summary(f.Failure, 320)
		if f.Passed == 0 && f.Failure == "" {
			f.Failure = "L1_REPORT · No passing test or incomplete test report"
		}
		return f, ""
	}
	stage := file.Path
	if result.Exit != 0 {
		last := ""
		if !book.Sensitive(result.Output) {
			for _, line := range strings.Split(result.Output, "\n") {
				if strings.TrimSpace(line) != "" {
					last = fault.Summary(line, 220)
				}
			}
		}
		failure := strings.TrimSpace(fmt.Sprintf("%s_EXIT · exit %d %s", stage, result.Exit, last))
		return book.Check{Failed: 1, Failure: failure}, failure
	}
	if file.Kind == "l3_cmd" {
		msg, err := previews(j.Artifacts, e.PreviewBase, j.ID, result.Output)
		if err != nil {
			return book.Check{Failed: 1, Failure: err.Error()}, err.Error()
		}
		if msg != "" {
			return book.Check{Passed: 1}, "L3 · " + msg
		}
	}
	return book.Check{Passed: 1}, ""
}
