// Mac apps, installed and kept up to date by Installomator (https://github.com/Installomator/Installomator), an
// open-source installer widely used with Intune. Every label below was checked against Installomator v10.10, the
// version the device script downloads; each one checks the developer's Apple Team ID before installing.
// team is that Team ID, copied from the label, so the page can show who signs the app.
export const INSTALLOMATOR = Object.freeze({
  version: process.env.INSTALLOMATOR_VERSION || '10.10',
  url: process.env.INSTALLOMATOR_URL || 'https://raw.githubusercontent.com/Installomator/Installomator/v10.10/Installomator.sh',
  sha256: process.env.INSTALLOMATOR_SHA256 || '3ed5d385cd8d4a0d8f61c58ee11d89322f0298ed4700863a62cb13857ff175db'
});

export const MAC_APPS = [
  { label: "1password8", name: "1Password", vendor: "AgileBits", team: "2BUA8C4S2C" },
  { label: "anydesk", name: "AnyDesk", vendor: "AnyDesk", team: "KHRWM533LU" },
  { label: "boxdrive", name: "Box", vendor: "Box", team: "M683GB7CPW" },
  { label: "brave", name: "Brave Browser", vendor: "Brave", team: "KL8N8XSYF4" },
  { label: "webexmeetings", name: "Cisco Webex Meetings", vendor: "Cisco", team: "DE8Y96K9QP" },
  { label: "citrixworkspace", name: "Citrix Workspace", vendor: "Citrix", team: "S272Y5R93J" },
  { label: "microsoftcompanyportal", name: "Company Portal", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "cyberduck", name: "Cyberduck", vendor: "iterate", team: "G69SCX94XU" },
  { label: "displaylinkmanager", name: "DisplayLink Manager", vendor: "DisplayLink", team: "73YQY62QM3" },
  { label: "docker", name: "Docker", vendor: "Docker", team: "9BNSXJN65R" },
  { label: "dropbox", name: "Dropbox", vendor: "Dropbox", team: "G7HH3F8CAK" },
  { label: "figma", name: "Figma", vendor: "Figma", team: "T8RA8NE3B7" },
  { label: "firefoxpkg", name: "Firefox", vendor: "Mozilla", team: "43AQ936H96" },
  { label: "googlechromepkg", name: "Google Chrome", vendor: "Google", team: "EQHXZ8M8AV" },
  { label: "googledrivefilestream", name: "Google Drive", vendor: "Google", team: "EQHXZ8M8AV" },
  { label: "grammarly", name: "Grammarly Desktop", vendor: "Grammarly", team: "W8F64X92K3" },
  { label: "handbrake", name: "HandBrake", vendor: "HandBrake", team: "5X9DE89KYV" },
  { label: "iterm2", name: "iTerm", vendor: "iTerm2", team: "H7V7XYVQ7D" },
  { label: "keepassxc", name: "KeePassXC", vendor: "KeePassXC", team: "G2S7P7J672" },
  { label: "libreoffice", name: "LibreOffice", vendor: "The Document Foundation", team: "7P5S3ZLCN7" },
  { label: "microsoftdefenderatp", name: "Microsoft Defender", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftedgeenterprisestable", name: "Microsoft Edge", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftexcel", name: "Microsoft Excel", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftoutlook", name: "Microsoft Outlook", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftpowerpoint", name: "Microsoft PowerPoint", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftteamsnew", name: "Microsoft Teams", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "microsoftword", name: "Microsoft Word", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "miro", name: "Miro", vendor: "Miro", team: "M3GM7MFY7U" },
  { label: "notion", name: "Notion", vendor: "Notion", team: "LBQJ96FQ8D" },
  { label: "obsidian", name: "Obsidian", vendor: "Obsidian", team: "6JSW4SJWN9" },
  { label: "microsoftonedrive", name: "OneDrive", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "opera", name: "Opera", vendor: "Opera", team: "A2P9LX4JPN" },
  { label: "postman", name: "Postman", vendor: "Postman", team: "H7H8Q7M5CK" },
  { label: "rectangle", name: "Rectangle", vendor: "Rectangle", team: "XSYZ3E4B7D" },
  { label: "signal", name: "Signal", vendor: "Signal", team: "U68MSDN6DR" },
  { label: "slack", name: "Slack", vendor: "Slack", team: "BQR82RBBHL" },
  { label: "spotify", name: "Spotify", vendor: "Spotify", team: "2FNC3A47ZF" },
  { label: "teamviewer", name: "TeamViewer", vendor: "TeamViewer", team: "H7UGFBUGV6" },
  { label: "thunderbird", name: "Thunderbird", vendor: "Mozilla", team: "43AQ936H96" },
  { label: "visualstudiocode", name: "Visual Studio Code", vendor: "Microsoft", team: "UBF8T346G9" },
  { label: "vivaldi", name: "Vivaldi", vendor: "Vivaldi", team: "4XF3XNRN6Y" },
  { label: "vlc", name: "VLC", vendor: "VideoLAN", team: "75GAHG3SZQ" },
  { label: "whatsapp", name: "WhatsApp", vendor: "WhatsApp", team: "57T9237FN3" },
  { label: "zoom", name: "zoom.us", vendor: "Zoom", team: "BJ4HAAB9B3" }
];
export const macApp = label => MAC_APPS.find(a => a.label === label) || null;

// How often Intune runs the script on each Mac (it updates only when a newer version exists).
export const FREQUENCIES = { PT6H: 'Every 6 hours', PT12H: 'Every 12 hours', P1D: 'Every day', P1W: 'Every week' };
// What to do when the app is open: Installomator's BLOCKING_PROCESS_ACTION values.
export const WHEN_OPEN = { prompt_user: 'Ask the user to quit it', tell_user_then_kill: 'Tell the user, then close it', silent_fail: 'Skip and try next time', kill: 'Close it without asking' };

const sh = v => String(v).replace(/'/g, `'"'"'`);
// The zsh script Intune runs as root. It downloads the pinned Installomator, refuses it unless the SHA-256 matches,
// then installs or updates one app. DEBUG=0 is required: Installomator only pretends to install without it.
export function macScript(label, { whenOpen = 'prompt_user', notify = 'success' } = {}) {
  const app = macApp(label);
  if (!app) throw new Error('That Mac app isn’t in the verified list.');
  if (!WHEN_OPEN[whenOpen]) whenOpen = 'prompt_user';
  return [
    '#!/bin/zsh',
    `# NexpatchOnline: install or update ${app.name} with Installomator ${INSTALLOMATOR.version}.`,
    `LABEL='${sh(label)}'`,
    `URL='${sh(INSTALLOMATOR.url)}'`,
    `SHA='${sh(INSTALLOMATOR.sha256)}'`,
    'LOG=/Library/Logs/NexpatchOnline',
    'mkdir -p "$LOG"',
    'exec >> "$LOG/$LABEL.log" 2>&1',
    `echo "--- $(date -u '+%Y-%m-%dT%H:%M:%SZ') $LABEL"`,
    'TMP=$(mktemp -d /private/tmp/nexpatch.XXXXXX) || exit 1',
    `trap 'rm -rf "$TMP"' EXIT`,
    'if ! /usr/bin/curl -fsSL --retry 3 --max-time 120 -o "$TMP/Installomator.sh" "$URL"; then echo "Download failed"; exit 1; fi',
    `GOT=$(/usr/bin/shasum -a 256 "$TMP/Installomator.sh" | /usr/bin/awk '{print $1}')`,
    'if [[ "$GOT" != "$SHA" ]]; then echo "Checksum mismatch ($GOT), not running it"; exit 1; fi',
    `/bin/zsh "$TMP/Installomator.sh" "$LABEL" DEBUG=0 NOTIFY=${notify === 'silent' ? 'silent' : 'success'} BLOCKING_PROCESS_ACTION=${whenOpen} LOGGING=INFO`,
    'CODE=$?',
    'echo "NEXPATCH-RESULT label=$LABEL exit=$CODE"',
    'exit $CODE', ''
  ].join('\n');
}
