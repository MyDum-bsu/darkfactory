package verify

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestFileRunners(t *testing.T) {
	for _, tc := range []struct {
		File
		src string
	}{{File{"go", "core_test.go"}, `package sample
import "testing"
func TestPass(t *testing.T){core()};func TestFailure(t *testing.T){t.Fail()};func TestSkip(t *testing.T){t.Skip()}`}, {File{"node", "test.cjs"}, `const {test,describe}=require('node:test');describe('all',()=>{test('one',()=>{});test('failure',()=>{throw Error()});test.skip('skip',()=>{})})`}, {File{"pytest", "test_file.py"}, "import pytest\ndef test_one(): pass\ndef test_failure(): assert False\ndef test_skip(): pytest.skip()"}, {File{"playwright", "runner.spec.cjs"}, `const {test}=require('@playwright/test');test('one',()=>{});test('failure',()=>{throw Error()});test.skip('skip',()=>{})`}} {
		t.Run(tc.Kind, func(t *testing.T) {
			dir := t.TempDir()
			write := func(name, text string) {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			write(tc.Path, tc.src)
			write("go.mod", "module sample\n\ngo 1.27\n")
			write("core.go", "package sample; func core(){}")
			write("neighbor_test.go", `package sample;import "testing";func TestOther(t *testing.T){t.Fail()}`)
			modules, _ := filepath.Abs("../../web/node_modules")
			t.Setenv("PATH", filepath.Join(modules, ".bin")+":"+os.Getenv("PATH"))
			t.Setenv("NODE_PATH", modules)
			args, e := tc.Args(dir)
			if e != nil {
				t.Fatal(e)
			}
			if tc.Kind == "playwright" {
				if _, err := os.Stat(filepath.Join(modules, ".bin", "playwright")); os.IsNotExist(err) {
					if _, lpErr := exec.LookPath("playwright"); lpErr != nil {
						t.Skip("playwright binary absent in clean offline worktree")
					}
				}
				if args[0] != "playwright" || args[3] != "--output=/tmp/playwright" {
					t.Fatal(args)
				}
				args[3] = "--output=" + filepath.Join(dir, "playwright")
			}
			cmd := exec.Command(args[0], args[1:]...)
			cmd.Dir = dir
			report, e := os.CreateTemp(dir, "report")
			if e != nil {
				t.Fatal(e)
			}
			cmd.ExtraFiles = []*os.File{report}
			out, e := cmd.Output()
			report.Close()
			if e == nil {
				t.Fatal("expected failure")
			}
			if tc.Kind == "pytest" {
				out, _ = os.ReadFile(report.Name())
			}
			c := Parse(tc.Kind, out)
			if c.Passed != 1 || c.Skipped != 1 || c.Failed != 1 || c.Failure == "" || Passed(c) {
				t.Fatalf("%+v", c)
			}
			if Passed(Parse(tc.Kind, out[:len(out)/2])) {
				t.Fatal("truncated report")
			}
		})
	}
}
