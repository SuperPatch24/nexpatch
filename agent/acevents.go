package main

import (
	"encoding/xml"
	"sort"
	"strconv"
	"strings"
)

// AcEvent is one App Control block or audit, in the same shape the NexpatchOnline App Control collector sends.
type AcEvent struct {
	Time       string `json:"time"`
	Action     string `json:"action"` // blocked or audited
	Path       string `json:"path"`
	Process    string `json:"process,omitempty"`
	Policy     string `json:"policy,omitempty"`
	SHA1       string `json:"sha1,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
	SHA256Flat string `json:"sha256Flat,omitempty"`
	Publisher  string `json:"publisher,omitempty"`
	Issuer     string `json:"issuer,omitempty"`
	IssuerTbs  string `json:"issuerTbs,omitempty"`
	User       string `json:"user,omitempty"`
}

// Code Integrity events: 3076 audit, 3077 block, 3089 signer details (shares the ActivityID of the event it describes).
const AcChannel = "Microsoft-Windows-CodeIntegrity/Operational"
const AcMaxEvents = 300

type ciEvent struct {
	System struct {
		EventID     int   `xml:"EventID"`
		RecordID    int64 `xml:"EventRecordID"`
		TimeCreated struct {
			SystemTime string `xml:"SystemTime,attr"`
		} `xml:"TimeCreated"`
		Correlation struct {
			ActivityID string `xml:"ActivityID,attr"`
		} `xml:"Correlation"`
		Security struct {
			UserID string `xml:"UserID,attr"`
		} `xml:"Security"`
	} `xml:"System"`
	Data []struct {
		Name  string `xml:"Name,attr"`
		Value string `xml:",chardata"`
	} `xml:"EventData>Data"`
}

// AcQuery is the XPath filter for events after lastRecord (or the last 7 days on the first run).
func AcQuery(lastRecord int64) string {
	if lastRecord <= 0 {
		return "*[System[(EventID=3076 or EventID=3077 or EventID=3089) and TimeCreated[timediff(@SystemTime) <= 604800000]]]"
	}
	return "*[System[(EventID=3076 or EventID=3077 or EventID=3089) and EventRecordID > " + strconv.FormatInt(lastRecord, 10) + "]]"
}

// ParseAcEvents turns rendered event XML into AcEvents. drives maps NT device paths (\Device\HarddiskVolume3)
// to drive letters (C:); account turns a SID into DOMAIN\user. It returns the events (at most max) and the
// highest record ID it covered, so the next run continues after it.
func ParseAcEvents(xmls []string, drives map[string]string, account func(string) string, max int) ([]AcEvent, int64) {
	var all []ciEvent
	var last int64
	for _, x := range xmls {
		var e ciEvent
		if xml.Unmarshal([]byte(x), &e) != nil {
			continue
		}
		all = append(all, e)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].System.RecordID < all[j].System.RecordID })
	field := func(e ciEvent, name string) string {
		for _, d := range e.Data {
			if strings.EqualFold(d.Name, name) {
				return strings.TrimSpace(d.Value)
			}
		}
		return ""
	}
	signers := map[string]ciEvent{}
	for _, e := range all {
		if e.System.EventID == 3089 {
			if id := strings.ToUpper(e.System.Correlation.ActivityID); id != "" {
				if _, ok := signers[id]; !ok {
					signers[id] = e
				}
			}
		}
	}
	var out []AcEvent
	for _, e := range all {
		if e.System.EventID != 3076 && e.System.EventID != 3077 {
			if e.System.RecordID > last {
				last = e.System.RecordID
			}
			continue
		}
		if len(out) >= max {
			break // the rest is sent next time
		}
		if e.System.RecordID > last {
			last = e.System.RecordID
		}
		ev := AcEvent{Time: e.System.TimeCreated.SystemTime, Action: "audited", Path: DosPath(field(e, "File Name"), drives),
			Process: DosPath(field(e, "Process Name"), drives), Policy: field(e, "PolicyName"), SHA1: field(e, "SHA1 Hash"),
			SHA256: field(e, "SHA256 Hash"), SHA256Flat: field(e, "SHA256 Flat Hash")}
		if e.System.EventID == 3077 {
			ev.Action = "blocked"
		}
		if s, ok := signers[strings.ToUpper(e.System.Correlation.ActivityID)]; ok && e.System.Correlation.ActivityID != "" {
			ev.Publisher, ev.Issuer, ev.IssuerTbs = field(s, "PublisherName"), field(s, "IssuerName"), field(s, "IssuerTBSHash")
		}
		if sid := e.System.Security.UserID; sid != "" && account != nil {
			ev.User = account(sid)
		}
		if ev.Path != "" {
			out = append(out, ev)
		}
	}
	return out, last
}

// DosPath turns \Device\HarddiskVolume3\Program Files\x.exe into C:\Program Files\x.exe when the volume is known.
func DosPath(p string, drives map[string]string) string {
	for dev, letter := range drives {
		if len(p) > len(dev) && strings.EqualFold(p[:len(dev)], dev) && p[len(dev)] == '\\' {
			return letter + p[len(dev):]
		}
	}
	return p
}
