//go:build !windows

package main

// App Control events only exist on Windows.
func collectAcEvents(lastRecord int64) ([]AcEvent, int64) { return nil, lastRecord }
