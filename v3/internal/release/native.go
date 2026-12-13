package release

import (
	"context"
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/strict"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Native is never selected by discovery. Pin the exact repository and the
// local, version-reporting probe; deploy and rollback remain site hooks.
type Native struct {
	Remote, AskPass, CloudProject, Trigger, Probe string
	HealthURL                                     string `yaml:"health_url"`
}
type Pipeline struct {
	Branch string
	Native
	Project, Repo string
	Fallback      Transport
}

// Publication needs the selected immutable objects, never the checkout's
// remotes, URL rewrites, credential helpers or repo-specific Git settings.
// A disposable bare repository shares objects without copying a source tree.
func (p Pipeline) publication(ctx context.Context, dir string) (func(...string) ([]byte, error), error) {
	objects, err := runtime.Git(p.Repo, "rev-parse", "--path-format=absolute", "--git-path", "objects")
	if err != nil || !filepath.IsAbs(objects) {
		return nil, book.ErrDenied
	}
	if real, err := filepath.EvalSymlinks(objects); err != nil || real != objects {
		return nil, book.ErrDenied
	}
	if _, err := runtime.Git(dir, "init", "--bare", "--template="); err != nil {
		return nil, err
	}
	return func(args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "/usr/bin/git", append([]string{"--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "credential.helper="}, args...)...)
		cmd.Env = []string{"GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ASKPASS=" + p.AskPass, "PATH=/usr/bin:/bin", "GIT_OBJECT_DIRECTORY=" + objects}
		cmd.Dir = dir
		return cmd.Output()
	}, nil
}

func validSlug(name string) bool {
	slug := strings.TrimSuffix(name, ".git")
	return regexp.MustCompile("^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$").MatchString(slug) && !strings.Contains(slug, "..") && !strings.HasSuffix(slug, ".") && !strings.EqualFold(slug, "personal-intel") && !strings.EqualFold(slug, "moml-course")
}
func (p Pipeline) Valid() bool {
	if p.Branch != "" && p.Branch != "main" && p.Branch != "master" {
		return false
	}
	u, e := url.Parse(p.Remote)
	if e != nil || !Allowed(p.Project) || u.Scheme != "https" || u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" || u.Host != "github.com" && u.Host != "gitlab.com" {
		return false
	}
	parts := strings.Split(u.Path, "/")
	if len(parts) != 3 || !regexp.MustCompile(`^[a-zA-Z0-9_-]+$`).MatchString(parts[1]) || !validSlug(parts[2]) {
		return false
	}
	if p.CloudProject != "" && (!Allowed(p.CloudProject) || !Allowed(p.Trigger)) {
		return false
	}
	if p.HealthURL != "" && p.Probe != "" {
		return false
	}
	target := p.Probe
	if p.HealthURL != "" {
		target = p.HealthURL
	}
	if target == "" {
		return p.Fallback != nil
	}
	v, e := url.Parse(target)
	if e != nil || v.Scheme != "http" || v.Hostname() != "127.0.0.1" || v.User != nil || v.RawQuery != "" || v.Fragment != "" || v.RawPath != "" || v.ForceQuery || strings.Contains(v.Path, "..") || strings.ContainsAny(v.Path, "\\\t\r\n") || p.HealthURL == "" && v.Path != "/version" {
		return false
	}
	port, e := strconv.Atoi(v.Port())
	return e == nil && port > 0 && port <= 65535
}
func (p Pipeline) Step(parent context.Context, stage, sha string) (string, error) {
	if !p.Valid() || !SHA.MatchString(sha) || parent.Err() != nil {
		return "", book.ErrDenied
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	if p.Branch == "" {
		p.Branch = "main"
	}
	ref := "refs/heads/" + p.Branch
	switch stage {
	case "push":
		branch, err := runtime.Git(p.Repo, "symbolic-ref", "HEAD")
		if err != nil || branch != ref || !runtime.Clean(p.Repo, sha) {
			return "", book.ErrDenied
		}
		dir, err := os.MkdirTemp("", "df3-publish-*")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(dir)
		git, err := p.publication(ctx, dir)
		if err != nil {
			return "", err
		}
		if _, e := git("push", "--no-follow-tags", "--recurse-submodules=no", p.Remote, sha+":"+ref); e != nil {
			return "", book.ErrDenied
		}
		b, e := git("ls-remote", "--exit-code", p.Remote, ref)
		if e != nil || strings.TrimSpace(string(b)) != sha+"\t"+ref {
			return "", book.ErrDenied
		}
	case "ci":
		if p.CloudProject == "" {
			if p.Fallback == nil {
				return "", book.ErrDenied
			}
			return p.Fallback.Step(ctx, stage, sha)
		}
		for {
			cmd := exec.CommandContext(ctx, "gcloud", "builds", "list", "--project="+p.CloudProject, "--filter=substitutions.COMMIT_SHA="+sha, "--sort-by=~createTime", "--limit=30", "--format=json(status,buildTriggerId,substitutions)")
			out, e := cmd.Output()
			var rows []struct {
				Status, BuildTriggerID string
				Substitutions          map[string]string
			}
			if e != nil || strict.Decode(out, &rows) != nil {
				return "", book.ErrDenied
			}
			for _, v := range rows {
				if v.BuildTriggerID != p.Trigger || v.Substitutions["COMMIT_SHA"] != sha || v.Substitutions["BRANCH_NAME"] != p.Branch {
					continue
				}
				switch v.Status {
				case "SUCCESS":
					return sha, nil
				case "PENDING", "QUEUED", "WORKING":
				default:
					return "", book.ErrDenied
				}
				break
			}
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(10 * time.Second):
			}
		}
	case "smoke":
		if p.Probe == "" && p.HealthURL == "" {
			return p.Fallback.Step(ctx, stage, sha)
		}
		target := p.Probe
		if p.HealthURL != "" {
			target = p.HealthURL
		}
		cl := http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return book.ErrDenied }}
		req, e := http.NewRequestWithContext(ctx, "GET", target, nil)
		if e != nil {
			return "", e
		}
		res, e := cl.Do(req)
		if e != nil {
			return "", e
		}
		defer res.Body.Close()
		if p.HealthURL != "" {
			if res.StatusCode != http.StatusOK {
				return "", book.ErrDenied
			}
			return sha, nil
		}
		data, e := io.ReadAll(io.LimitReader(res.Body, 4097))
		var probe struct {
			SHA     string
			Healthy bool
		}
		if e != nil || len(data) > 4096 || res.StatusCode != 200 || strict.Decode(data, &probe) != nil || !probe.Healthy || probe.SHA != sha {
			return "", book.ErrDenied
		}
	case "deploy", "rollback":
		if p.Fallback == nil {
			return "", book.ErrDenied
		}
		return p.Fallback.Step(ctx, stage, sha)
	default:
		return "", book.ErrDenied
	}
	return sha, nil
}
