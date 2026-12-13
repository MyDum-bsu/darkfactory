package book

import (
	"crypto/rand"
	"strings"
	"testing"
)

func TestSensitive(t *testing.T) {
	for _, s := range []string{
		"task-scheduler-v2", "flask-sqlalchemy", "--ask-for-approval", "mask-attention-head",
		"2026-12-13 11:30:05", "2026-12-13T11:30:05.123456789Z", "1700000000000", "1000000000", "0123456789",
		"3.14159265358979", "0.1234567890123456789",
		`Secret: os.Getenv("DF3_OWNER_KEY")`, "Token: rand.Text()", `"Bearer "+s.Secret`,
		`token = getToken()`, "token: string", "secret = process.env.CREDENTIAL", "Secret: cfg.Secret",
		`(/home/)`,
	} {
		if Sensitive(s) {
			t.Errorf("unexpected private match on %q", s)
		}
	}
	value := rand.Text()
	for i, s := range []string{
		"sk-" + value, "ghp_" + value, "github_pat_" + value, "AKIA" + value[:16], "AIza" + value,
		"12345678:" + value, "Bearer " + value, "token=" + value, "password=" + value,
		`{"api_key":` + `"` + value + `"}`, "Secret: " + "'" + value + "'", "Token: rand.Text(), password=" + value,
		"-----BEGIN " + "PRIVATE " + "KEY-----", "user" + "@example.invalid", "/home/" + "example/project",
		"+" + strings.Repeat("1", 11), "+1 (202) " + "555-0100", "202-" + "555-0100", "8 (999) " + "123-45-67",
	} {
		if !Sensitive(s) {
			t.Errorf("missed private fixture %d", i)
		}
	}
}
