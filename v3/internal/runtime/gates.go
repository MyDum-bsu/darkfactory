package runtime

import (
	"bufio"
	"context"
	"df3/internal/book"
	"df3/internal/fault"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var objectID = regexp.MustCompile("^[0-9a-f]{40}$")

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
	cmd := exec.CommandContext(ctx, "git", "-c", "core.hooksPath=/dev/null", "log", "--format=%x01%B", "-p", "--diff-merges=first-parent", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", base+".."+sha, "--")
	cmd.Dir = tree
	cmd.Env = []string{"PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_NO_REPLACE_OBJECTS=1"}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return fault.New("HYGIENE_GIT", "Cannot inspect the candidate history")
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()
	scan := bufio.NewScanner(out)
	scan.Buffer(make([]byte, 64<<10), 64<<20)
	commit := false
	for scan.Scan() {
		s := scan.Text()
		if strings.HasPrefix(s, "\x01") {
			commit = true
		}
		if strings.HasPrefix(s, "diff --git ") {
			commit = false
		}
		if strings.HasPrefix(s, "Binary files ") {
			return fault.New("HYGIENE_BINARY", "Move binary artifacts outside Git or enroll an audited artifact hook")
		}
		if !commit && !strings.HasPrefix(s, "+") {
			continue
		}
		if book.Sensitive(s) {
			return fault.New("HYGIENE_PRIVATE", "Remove credentials or personal data from committed changes before submitting")
		}
		if !ModelsAllowed(s) {
			return fault.New("HYGIENE_MODEL", "Use only models in the enrolled active pool")
		}
	}
	if scan.Err() != nil || cmd.Wait() != nil {
		return fault.New("HYGIENE_INCOMPLETE", "Git history scan failed or timed out")
	}
	return nil
}

func (j Job) CheckHead(sha string) (string, error) {
	if !objectID.MatchString(sha) || !objectID.MatchString(j.SHA) || !Clean(j.Tree, sha) {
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
	if j.ReadOnly {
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
