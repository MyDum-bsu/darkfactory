package verify

import (
	"bytes"
	"df3/internal/book"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

var tap = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`(?m)^ *(not ok|ok) [0-9]+ - ([^\r\n]+)`) })

func Parse(kind string, out []byte) (c book.Check) {
	fail := func(name string) {
		c.Failed++
		if c.Failure == "" {
			c.Failure = name
		}
	}
	switch kind {
	case "go":
		complete := false
		for line := range bytes.Lines(out) {
			var v struct{ Action, Test string }
			if json.Unmarshal(line, &v) != nil {
				fail("invalid json")
				break
			}
			if v.Test == "" {
				complete = v.Action == "pass" || v.Action == "fail"
				if v.Action == "fail" && c.Failed == 0 {
					fail("package")
				}
				continue
			}
			complete = false
			switch v.Action {
			case "pass":
				c.Passed++
			case "skip":
				c.Skipped++
			case "fail":
				fail(v.Test)
			}
		}
		if !complete {
			fail("incomplete")
		}
	case "node":
		loc := tap().FindAllSubmatchIndex(out, -1)
		for i, m := range loc {
			end := len(out)
			if i+1 < len(loc) {
				end = loc[i+1][0]
			}
			if bytes.Contains(out[m[1]:end], []byte("type: 'suite'")) {
				continue
			}
			name := string(out[m[4]:m[5]])
			if string(out[m[2]:m[3]]) == "not ok" {
				fail(name)
			} else if strings.Contains(name, "# SKIP") || strings.Contains(name, "# TODO") {
				c.Skipped++
			} else {
				c.Passed++
			}
		}
		if !bytes.Contains(out, []byte("\n# duration_ms ")) || !bytes.Contains(out, []byte(fmt.Sprintf("\n# tests %d\n", c.Passed+c.Failed+c.Skipped))) || !bytes.Contains(out, []byte(fmt.Sprintf("\n# pass %d\n", c.Passed))) {
			fail("incomplete")
		}
	case "pytest", "playwright":
		d := xml.NewDecoder(bytes.NewReader(out))
		total, bad := 0, 0
		reported := false
		for {
			v, e := d.Token()
			if e != nil {
				if e != io.EOF {
					fail("invalid junit")
				}
				break
			}
			if tag, ok := v.(xml.StartElement); ok && tag.Name.Local == "testsuite" {
				for _, a := range tag.Attr {
					switch a.Name.Local {
					case "tests", "errors", "failures":
						n, e := strconv.Atoi(a.Value)
						if e != nil || n < 0 {
							fail("invalid count")
						}
						if a.Name.Local == "tests" {
							reported = true
							total += n
						} else {
							bad += n
						}
					}
				}
			}
			if tag, ok := v.(xml.StartElement); ok && tag.Name.Local == "testcase" {
				var test struct {
					Name    string    `xml:"name,attr"`
					Failure *struct{} `xml:"failure"`
					Error   *struct{} `xml:"error"`
					Skipped *struct{} `xml:"skipped"`
				}
				if d.DecodeElement(&test, &tag) != nil {
					fail("invalid junit")
					break
				}
				if test.Error != nil || test.Failure != nil {
					fail(test.Name)
				} else if test.Skipped != nil {
					c.Skipped++
				} else {
					c.Passed++
				}
			}
		}
		if !reported || total != c.Passed+c.Failed+c.Skipped || bad != c.Failed {
			fail("incomplete")
		}
	}
	if book.Sensitive(c.Failure) {
		c.Failure = "redacted"
	}
	return
}

type File struct{ Kind, Path string }

func (f File) Args(tree string) ([]string, error) {
	if !filepath.IsLocal(f.Path) || strings.HasPrefix(f.Path, "-") || !book.Clean(f.Path) {
		return nil, book.ErrDenied
	}
	p := filepath.Join(tree, f.Path)
	if real, e := filepath.EvalSymlinks(p); e != nil || real != p {
		return nil, book.ErrDenied
	}
	switch f.Kind {
	case "node":
		return []string{"node", "--test", "--test-reporter=tap", f.Path}, nil
	case "pytest":
		return []string{"pytest", "-q", "--junitxml=/dev/fd/3", f.Path}, nil
	case "playwright":
		return []string{"playwright", "test", "--reporter=junit", "--output=/tmp/playwright", "/" + regexp.QuoteMeta(f.Path) + "$"}, nil
	case "go":
		if strings.HasSuffix(f.Path, "_test.go") {
			file, e := parser.ParseFile(token.NewFileSet(), p, nil, parser.SkipObjectResolution)
			if e != nil {
				return nil, e
			}
			var names []string
			for _, decl := range file.Decls {
				if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && strings.HasPrefix(fn.Name.Name, "Test") {
					names = append(names, fn.Name.Name)
				}
			}
			if len(names) > 0 {
				return []string{"go", "test", "-json", "-race", "-count=1", "-run", "^(" + strings.Join(names, "|") + ")$", "./" + filepath.Dir(f.Path)}, nil
			}
		}
	}
	return nil, book.ErrDenied
}
func Passed(c book.Check) bool { return c.Passed > 0 && c.Failed == 0 && c.Exit == 0 }
