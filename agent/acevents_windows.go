//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

var (
	modwevtapi       = syscall.NewLazyDLL("wevtapi.dll")
	procEvtQuery     = modwevtapi.NewProc("EvtQuery")
	procEvtNext      = modwevtapi.NewProc("EvtNext")
	procEvtRender    = modwevtapi.NewProc("EvtRender")
	procEvtClose     = modwevtapi.NewProc("EvtClose")
	procQueryDosDevW = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryDosDeviceW")
)

const (
	evtQueryChannelPath      = 0x1
	evtQueryForwardDirection = 0x100
	evtRenderEventXML        = 1
	errNoMoreItems           = 259
)

// collectAcEvents reads new App Control events from the Code Integrity log. On any error it returns what it has,
// and the record to continue from, so a problem with the log never stops the agent's report.
func collectAcEvents(lastRecord int64) ([]AcEvent, int64) {
	xmls := queryEventXML(AcChannel, AcQuery(lastRecord), AcMaxEvents*3)
	if len(xmls) == 0 {
		return nil, lastRecord
	}
	events, last := ParseAcEvents(xmls, driveMap(), accountName, AcMaxEvents)
	if last < lastRecord {
		last = lastRecord
	}
	return events, last
}

func queryEventXML(channel, query string, max int) []string {
	if procEvtQuery.Find() != nil {
		return nil
	}
	ch, _ := syscall.UTF16PtrFromString(channel)
	q, _ := syscall.UTF16PtrFromString(query)
	h, _, _ := procEvtQuery.Call(0, uintptr(unsafe.Pointer(ch)), uintptr(unsafe.Pointer(q)), evtQueryChannelPath|evtQueryForwardDirection)
	if h == 0 {
		return nil
	}
	defer procEvtClose.Call(h)
	var out []string
	handles := make([]uintptr, 32)
	for len(out) < max {
		var got uint32
		r, _, err := procEvtNext.Call(h, uintptr(len(handles)), uintptr(unsafe.Pointer(&handles[0])), 2000, 0, uintptr(unsafe.Pointer(&got)))
		if r == 0 {
			if errno, ok := err.(syscall.Errno); ok && errno == errNoMoreItems {
				break
			}
			break
		}
		for i := 0; i < int(got); i++ {
			if x := renderXML(handles[i]); x != "" {
				out = append(out, x)
			}
			procEvtClose.Call(handles[i])
		}
	}
	return out
}

func renderXML(h uintptr) string {
	var used, props uint32
	procEvtRender.Call(0, h, evtRenderEventXML, 0, 0, uintptr(unsafe.Pointer(&used)), uintptr(unsafe.Pointer(&props)))
	if used == 0 || used > 1<<20 {
		return ""
	}
	buf := make([]uint16, used/2+1)
	r, _, _ := procEvtRender.Call(0, h, evtRenderEventXML, uintptr(len(buf)*2), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&used)), uintptr(unsafe.Pointer(&props)))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf)
}

// driveMap maps \Device\HarddiskVolumeN to its drive letter for every mounted drive.
func driveMap() map[string]string {
	m := map[string]string{}
	for c := 'A'; c <= 'Z'; c++ {
		name, _ := syscall.UTF16PtrFromString(string(c) + ":")
		buf := make([]uint16, 512)
		if n, _, _ := procQueryDosDevW.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf))); n != 0 {
			if dev := syscall.UTF16ToString(buf); dev != "" {
				m[dev] = string(c) + ":"
			}
		}
	}
	return m
}

func accountName(sid string) string {
	s, err := syscall.StringToSid(sid)
	if err != nil {
		return sid
	}
	user, domain, _, err := s.LookupAccount("")
	if err != nil || user == "" {
		return sid
	}
	if domain != "" {
		return domain + `\` + user
	}
	return user
}
