/**
 * Safety guard for Turbo (auto-approve) mode.
 * Returns a short Vietnamese warning reason if a shell command is destructive
 * or high-risk and must always require explicit user confirmation; returns null
 * if the command is safe for Turbo auto-approval.
 */
const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+(?:[^\r\n;&|]*\s)?(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b/i, reason: 'Lệnh xóa đệ quy (rm -r / rm -rf) cần duyệt thủ công.' },
  { pattern: /\bfind\b[^\r\n;&|]*\s-delete\b/i, reason: 'Lệnh xóa hàng loạt (find -delete) cần duyệt thủ công.' },
  { pattern: /\b(?:rmdir|rd)\s+[^\r\n;&|]*\/s\b/i, reason: 'Lệnh xóa thư mục đệ quy (rmdir /s) cần duyệt thủ công.' },
  { pattern: /\bdel\s+[^\r\n;&|]*\/s\b/i, reason: 'Lệnh xóa tệp hàng loạt (del /s) cần duyệt thủ công.' },
  { pattern: /\b(?:remove-item|ri)\b[^\r\n;&|]*-(?:recurse|r)\b/i, reason: 'Lệnh xóa đệ quy (Remove-Item -Recurse) cần duyệt thủ công.' },
  { pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|diskpart|bcdedit|shutdown|reboot|poweroff|halt)\b/i, reason: 'Lệnh hệ thống/ổ đĩa nhạy cảm cần duyệt thủ công.' },
  { pattern: /(?:^|[\r\n;&|(]\s*)format\s+[a-z]:/i, reason: 'Lệnh format ổ đĩa cần duyệt thủ công.' },
  { pattern: /\bdd\s+[^\r\n;&|]*\b(?:if|of)=/i, reason: 'Lệnh ghi/đọc khối trực tiếp (dd) cần duyệt thủ công.' },
  { pattern: /\breg\s+delete\b/i, reason: 'Lệnh xóa Windows Registry cần duyệt thủ công.' },
  { pattern: /\bgit\s+push\b[^\r\n;&|]*(?:--force(?:-with-lease)?|\s-f\b)/i, reason: 'Lệnh git push --force cần duyệt thủ công.' },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: 'Lệnh git reset --hard cần duyệt thủ công.' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i, reason: 'Lệnh git clean -f xóa file chưa track cần duyệt thủ công.' },
  { pattern: /\b(?:curl|wget)\b[^\r\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|pwsh|powershell|python3?|node|perl|ruby)\b/i, reason: 'Lệnh tải và thực thi mã trực tiếp từ mạng cần duyệt thủ công.' },
  { pattern: /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\r\n|]*\|\s*(?:iex|invoke-expression)\b/i, reason: 'Lệnh tải và chạy PowerShell trực tiếp từ mạng cần duyệt thủ công.' },
  { pattern: /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n;&|]*\s-(?:e|enc|encodedcommand)\b/i, reason: 'Lệnh PowerShell mã hóa (-EncodedCommand) cần duyệt thủ công.' },
  { pattern: /\b(?:sudo|doas|runas)\s+\S|\bsu\s+-/i, reason: 'Lệnh nâng quyền hệ thống cần duyệt thủ công.' },
  { pattern: /\bchmod\s+[^\r\n;&|]*-R\b[^\r\n;&|]*\b777\b/i, reason: 'Lệnh mở toàn bộ quyền (chmod -R 777) cần duyệt thủ công.' },
  { pattern: /\b(?:chown\s+-R|takeown\b|icacls\b[^\r\n;&|]*\/grant)/i, reason: 'Lệnh thay đổi quyền sở hữu/truy cập hàng loạt cần duyệt thủ công.' },
];

export function isDangerousCommand(command: string): string | null {
  const text = String(command || '').trim();
  if (!text) return null;
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.pattern.test(text)) return rule.reason;
  }
  return null;
}
