package telemetry

import (
	"bytes"
	"df3/internal/fault"
	"encoding/json"
	"io"
	"os"
	"strings"
	"syscall"
	"unicode/utf8"
)

const maxKeysFileBytes = 64 * 1024

func readPrivateKeyFile(path string) ([]byte, error) {
	if strings.TrimSpace(path) == "" {
		return nil, fault.New("METER_KEY_FILE", "Supply a path to a regular 0600 key file")
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fault.New("METER_KEY_FILE", "Key file missing, symlinked, or unreadable")
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm() != 0600 || fi.Size() < 1 || fi.Size() > maxKeysFileBytes {
		return nil, fault.New("METER_KEY_FILE", "Key file must be a regular 0600 file between 1 and 65536 bytes")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxKeysFileBytes+1))
	if err != nil || int64(len(raw)) != fi.Size() || !utf8.Valid(raw) {
		return nil, fault.New("METER_KEY_FILE", "Key file changed during read or is not valid UTF-8")
	}
	return raw, nil
}

func validateKeyMap(keys map[string]string) (map[string]string, error) {
	if len(keys) == 0 {
		return nil, fault.New("METER_KEYS", "Machine key file contains no valid machine entries")
	}
	out := make(map[string]string, len(keys))
	for machine, secret := range keys {
		machine = strings.TrimSpace(machine)
		secret = strings.TrimSpace(secret)
		if !validID().MatchString(machine) || len(secret) < 32 || strings.ContainsAny(secret, "\r\n\x00") {
			return nil, fault.New("METER_KEYS", "Invalid machine ID or key shorter than 32 bytes")
		}
		out[machine] = secret
	}
	return out, nil
}

// LoadKeysFile reads machine HMAC keys from a regular 0600 JSON object or
// KEY=VALUE env file (supporting DF3_MACHINE_KEYS={...} or machine=secret lines).
func LoadKeysFile(path string) (map[string]string, error) {
	raw, err := readPrivateKeyFile(path)
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, fault.New("METER_KEYS", "Machine key file is empty")
	}
	if trimmed[0] == '{' {
		var keys map[string]string
		if json.Unmarshal(trimmed, &keys) != nil {
			return nil, fault.New("METER_KEYS", "Supply machine keys as a valid JSON object")
		}
		return validateKeyMap(keys)
	}
	keys := map[string]string{}
	for line := range strings.SplitSeq(string(trimmed), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return nil, fault.New("METER_KEYS", "Malformed env line in machine key file")
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		if k == "DF3_MACHINE_KEYS" {
			var nested map[string]string
			if json.Unmarshal([]byte(v), &nested) != nil {
				return nil, fault.New("METER_KEYS", "DF3_MACHINE_KEYS must be a JSON object")
			}
			for mk, mv := range nested {
				keys[mk] = mv
			}
			continue
		}
		keys[k] = v
	}
	return validateKeyMap(keys)
}

// LoadMachineKey loads the single HMAC key for machine from a regular 0600 file.
// The file may be a raw secret line, a JSON object keyed by machine name,
// or an env file with DF3_MACHINE_KEY=... / <machine>=... / DF3_MACHINE_KEYS={...}.
func LoadMachineKey(path, machine string) (string, error) {
	raw, err := readPrivateKeyFile(path)
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", fault.New("METER_KEY", "Machine key file is empty")
	}
	if strings.HasPrefix(trimmed, "{") {
		keys, err := LoadKeysFile(path)
		if err != nil {
			return "", err
		}
		sec := keys[machine]
		if len(sec) < 32 {
			return "", fault.New("METER_KEY", "Machine key not found in JSON key file for selected machine")
		}
		return sec, nil
	}
	if !strings.Contains(trimmed, "\n") && !strings.Contains(trimmed, "=") {
		if len(trimmed) < 32 || strings.ContainsAny(trimmed, "\r\n\x00") {
			return "", fault.New("METER_KEY", "Machine key must be at least 32 characters")
		}
		return trimmed, nil
	}
	for line := range strings.SplitSeq(trimmed, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		if k == "DF3_MACHINE_KEY" || k == machine {
			if len(v) < 32 || strings.ContainsAny(v, "\r\n\x00") {
				return "", fault.New("METER_KEY", "Machine key must be at least 32 characters")
			}
			return v, nil
		}
		if k == "DF3_MACHINE_KEYS" {
			var nested map[string]string
			if json.Unmarshal([]byte(v), &nested) == nil && len(nested[machine]) >= 32 {
				return strings.TrimSpace(nested[machine]), nil
			}
		}
	}
	return "", fault.New("METER_KEY", "No matching machine key found in key file")
}
