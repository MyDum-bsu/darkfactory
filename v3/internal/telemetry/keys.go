package telemetry

import (
	"bytes"
	"crypto/subtle"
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

func secretsEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func mergeSecret(existing, incoming string) (string, error) {
	incoming = strings.TrimSpace(incoming)
	if incoming == "" {
		return existing, nil
	}
	if existing == "" {
		return incoming, nil
	}
	if !secretsEqual(existing, incoming) {
		return "", fault.New("METER_KEYS", "Conflicting machine keys configured in key file")
	}
	return existing, nil
}

func putMachineKey(dst map[string]string, machine, secret string) error {
	machine = strings.TrimSpace(machine)
	secret = strings.TrimSpace(secret)
	if prev, exists := dst[machine]; exists {
		if !secretsEqual(prev, secret) {
			return fault.New("METER_KEYS", "Conflicting machine keys configured in key file")
		}
		return nil
	}
	dst[machine] = secret
	return nil
}

func parseKeysJSON(raw []byte, errMsg string) (map[string]string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return nil, fault.New("METER_KEYS", errMsg)
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, fault.New("METER_KEYS", errMsg)
	}
	out := map[string]string{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, fault.New("METER_KEYS", errMsg)
		}
		k, ok := kt.(string)
		if !ok {
			return nil, fault.New("METER_KEYS", errMsg)
		}
		vt, err := dec.Token()
		if err != nil {
			return nil, fault.New("METER_KEYS", errMsg)
		}
		v, ok := vt.(string)
		if !ok {
			return nil, fault.New("METER_KEYS", errMsg)
		}
		if err := putMachineKey(out, k, v); err != nil {
			return nil, err
		}
	}
	tok, err = dec.Token()
	if err != nil || tok != json.Delim('}') {
		return nil, fault.New("METER_KEYS", errMsg)
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, fault.New("METER_KEYS", errMsg)
	}
	return out, nil
}

func trimEnvValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
		v = strings.TrimSpace(v[1 : len(v)-1])
	}
	return v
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
		if err := putMachineKey(out, machine, secret); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// LoadKeysFile reads machine HMAC keys from a regular 0600 JSON object or
// KEY=VALUE env file (supporting DF_MACHINE_KEYS={...}, DF3_MACHINE_KEYS={...},
// or machine=secret lines) and fails closed on conflicting per-machine secrets.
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
		keys, err := parseKeysJSON(trimmed, "Supply machine keys as a valid JSON object")
		if err != nil {
			return nil, err
		}
		return validateKeyMap(keys)
	}
	keys := map[string]string{}
	singleKey := ""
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
		v = trimEnvValue(v)
		switch k {
		case "DF_MACHINE_KEYS", "DF3_MACHINE_KEYS":
			if v == "" {
				continue
			}
			nested, err := parseKeysJSON([]byte(v), k+" must be a JSON object")
			if err != nil {
				return nil, err
			}
			for mk, mv := range nested {
				if err := putMachineKey(keys, mk, mv); err != nil {
					return nil, err
				}
			}
		case "DF_MACHINE_KEY", "DF3_MACHINE_KEY":
			singleKey, err = mergeSecret(singleKey, v)
			if err != nil {
				return nil, err
			}
		default:
			if err := putMachineKey(keys, k, v); err != nil {
				return nil, err
			}
		}
	}
	return validateKeyMap(keys)
}

// LoadMachineKey loads the single HMAC key for machine from a regular 0600 file.
// The file may be a raw secret line, a JSON object keyed by machine name,
// or an env file with DF_MACHINE_KEY=... / DF3_MACHINE_KEY=... / <machine>=... /
// DF_MACHINE_KEYS={...} / DF3_MACHINE_KEYS={...}, failing closed on conflicts.
func LoadMachineKey(path, machine string) (string, error) {
	raw, err := readPrivateKeyFile(path)
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", fault.New("METER_KEY", "Machine key file is empty")
	}
	machine = strings.TrimSpace(machine)
	if strings.HasPrefix(trimmed, "{") {
		keys, err := parseKeysJSON([]byte(trimmed), "Supply machine keys as a valid JSON object")
		if err != nil {
			return "", err
		}
		keys, err = validateKeyMap(keys)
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
	mapKeys := map[string]string{}
	singleKey := ""
	directKey := ""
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
		v = trimEnvValue(v)
		switch {
		case k == "DF_MACHINE_KEY" || k == "DF3_MACHINE_KEY":
			singleKey, err = mergeSecret(singleKey, v)
			if err != nil {
				return "", err
			}
		case k == "DF_MACHINE_KEYS" || k == "DF3_MACHINE_KEYS":
			if v == "" {
				continue
			}
			nested, err := parseKeysJSON([]byte(v), k+" must be a JSON object")
			if err != nil {
				return "", err
			}
			for mk, mv := range nested {
				if err := putMachineKey(mapKeys, mk, mv); err != nil {
					return "", err
				}
			}
		case machine != "" && k == machine:
			directKey, err = mergeSecret(directKey, v)
			if err != nil {
				return "", err
			}
		}
	}
	if len(mapKeys) > 0 {
		mapKeys, err = validateKeyMap(mapKeys)
		if err != nil {
			return "", err
		}
	}
	selected := ""
	for _, candidate := range []string{singleKey, directKey, mapKeys[machine]} {
		selected, err = mergeSecret(selected, candidate)
		if err != nil {
			return "", err
		}
	}
	if selected == "" {
		return "", fault.New("METER_KEY", "No matching machine key found in key file")
	}
	if len(selected) < 32 || strings.ContainsAny(selected, "\r\n\x00") {
		return "", fault.New("METER_KEY", "Machine key must be at least 32 characters")
	}
	return selected, nil
}
