package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Logger writes one JSON object per line to logs\agent.log and keeps the newest few files.
// Every line has the time, level, run ID and device, so a support person can follow one run across files.
type Logger struct {
	mu       sync.Mutex
	dir      string
	maxBytes int64
	keep     int
	level    int
	run      string
	device   string
	echo     bool // also print to the console (interactive commands)
	f        *os.File
	size     int64
}

var levels = map[string]int{"debug": 0, "info": 1, "warn": 2, "error": 3}

func NewLogger(dir, level string, echo bool) *Logger {
	l := &Logger{dir: dir, maxBytes: 5 << 20, keep: 5, level: 1, run: randomRunID(), echo: echo}
	if v, ok := levels[strings.ToLower(level)]; ok {
		l.level = v
	}
	return l
}

func (l *Logger) SetDevice(d string) { l.mu.Lock(); l.device = d; l.mu.Unlock() }

func (l *Logger) Debug(msg string, kv ...any) { l.write("debug", msg, kv) }
func (l *Logger) Info(msg string, kv ...any)  { l.write("info", msg, kv) }
func (l *Logger) Warn(msg string, kv ...any)  { l.write("warn", msg, kv) }
func (l *Logger) Error(msg string, kv ...any) { l.write("error", msg, kv) }

func (l *Logger) write(level, msg string, kv []any) {
	if levels[level] < l.level {
		return
	}
	rec := map[string]any{"time": time.Now().UTC().Format(time.RFC3339Nano), "level": level, "msg": msg, "run": l.run, "version": AgentVersion}
	if l.device != "" {
		rec["device"] = l.device
	}
	for i := 0; i+1 < len(kv); i += 2 {
		k := fmt.Sprint(kv[i])
		if k == "time" || k == "level" || k == "msg" || k == "run" {
			k = "x_" + k
		}
		if err, ok := kv[i+1].(error); ok {
			rec[k] = err.Error()
		} else {
			rec[k] = kv[i+1]
		}
	}
	line, _ := json.Marshal(rec)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.echo {
		fmt.Printf("%-5s %s%s\n", strings.ToUpper(level), msg, kvText(kv))
	}
	if err := l.open(); err != nil {
		return
	}
	n, _ := l.f.Write(append(line, '\n'))
	l.size += int64(n)
	if l.size >= l.maxBytes {
		l.rotate()
	}
}

func kvText(kv []any) string {
	var b strings.Builder
	for i := 0; i+1 < len(kv); i += 2 {
		fmt.Fprintf(&b, " %v=%v", kv[i], kv[i+1])
	}
	return b.String()
}

func (l *Logger) path(i int) string {
	if i == 0 {
		return filepath.Join(l.dir, "agent.log")
	}
	return filepath.Join(l.dir, fmt.Sprintf("agent.%d.log", i))
}

func (l *Logger) open() error {
	if l.f != nil {
		return nil
	}
	if err := os.MkdirAll(l.dir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(l.path(0), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	st, _ := f.Stat()
	l.f, l.size = f, st.Size()
	return nil
}

// agent.log -> agent.1.log -> ... ; the oldest is deleted.
func (l *Logger) rotate() {
	if l.f != nil {
		l.f.Close()
		l.f = nil
	}
	_ = os.Remove(l.path(l.keep - 1))
	for i := l.keep - 2; i >= 0; i-- {
		_ = os.Rename(l.path(i), l.path(i+1))
	}
	l.size = 0
}

func (l *Logger) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f != nil {
		l.f.Close()
		l.f = nil
	}
}

// Tail returns the last n lines of the current log (for status and diag).
func (l *Logger) Tail(n int) []string {
	b, err := os.ReadFile(l.path(0))
	if err != nil {
		return nil
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

// LogLine is one log entry as sent to NexpatchOnline: time, level, message and the remaining fields as text.
type LogLine struct {
	At     string `json:"at"`
	Level  string `json:"level"`
	Msg    string `json:"msg"`
	Detail string `json:"detail,omitempty"`
}

// TailLog returns up to n of the newest log lines written within maxAge, oldest first.
// It reads the newest log files only as far back as it needs, and skips lines it can't parse.
func TailLog(dir string, n int, maxAge time.Duration, now time.Time) []LogLine {
	files, _ := filepath.Glob(filepath.Join(dir, "agent*.log"))
	type fi struct {
		path string
		mod  time.Time
	}
	var list []fi
	for _, f := range files {
		if st, err := os.Stat(f); err == nil && now.Sub(st.ModTime()) <= maxAge {
			list = append(list, fi{f, st.ModTime()})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mod.After(list[j].mod) })
	var out []LogLine
	for _, f := range list {
		if len(out) >= n {
			break
		}
		lines := lastLines(f.path, n-len(out), 256<<10)
		var batch []LogLine
		for _, raw := range lines {
			var rec map[string]any
			if json.Unmarshal([]byte(raw), &rec) != nil {
				continue
			}
			at, _ := rec["time"].(string)
			if t, err := time.Parse(time.RFC3339Nano, at); err != nil || now.Sub(t) > maxAge {
				continue
			}
			lv, _ := rec["level"].(string)
			msg, _ := rec["msg"].(string)
			var keys []string
			for k := range rec {
				switch k {
				case "time", "level", "msg", "run", "version", "device":
				default:
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			var parts []string
			for _, k := range keys {
				parts = append(parts, k+"="+fmt.Sprint(rec[k]))
			}
			batch = append(batch, LogLine{At: at, Level: lv, Msg: clip(msg, 200), Detail: clip(strings.Join(parts, " "), 300)})
		}
		out = append(batch, out...) // older file goes first
	}
	if len(out) > n {
		out = out[len(out)-n:]
	}
	return out
}

// lastLines reads at most maxBytes from the end of a file and returns its last n complete lines.
func lastLines(path string, n int, maxBytes int64) []string {
	f, err := os.Open(path)
	if err != nil || n <= 0 {
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil
	}
	start := st.Size() - maxBytes
	if start < 0 {
		start = 0
	}
	buf := make([]byte, st.Size()-start)
	if _, err := f.ReadAt(buf, start); err != nil && len(buf) == 0 {
		return nil
	}
	lines := strings.Split(strings.TrimRight(string(buf), "\r\n"), "\n")
	if start > 0 && len(lines) > 0 {
		lines = lines[1:] // the first line may be cut off
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
