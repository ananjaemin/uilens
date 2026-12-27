/**
 * Labels that are never tapped, as regular expression sources for the `i` flag.
 * Words match from their start, so "format" does not block "Information" and
 * "lock" does not block "Clock".
 */
export const BLOCKED_ENGLISH = "\\b(?:" + [
  // Data loss and power
  "reset", "eras", "delet", "format", "wip(?:e|ing)\\b", "factory", "clear", "remov", "forget", "uninstall", "power", "restart", "reboot",
  "shut ?down", "force stop", "stop\\b", "disabl", "enabl", "turn (?:on|off)", "update", "install", "developer", "build number",
  // Connectivity: losing it can cut off adb or a phone call
  "airplane", "flight mode", "wi[\\s\\-\\u2010\\u2011]?fi", "bluetooth", "mobile (?:network|data)", "internet$", "hotspot", "tether", "vpn",
  "sims?\\b", "e-?sim", "pair", "disconnect", "cast\\b",
  // Locks and credentials
  "(?:un)?lock", "pins?\\b", "pass(?:word|code|key)", "biometric", "finger", "face\\b", "credential", "certificat", "encrypt",
  // Language, region and clock, which would change every later label
  "language", "region", "locale", "date\\b", "time zone",
  // Accounts, money and anything that reaches another person
  "account", "sign (?:in|out)", "log ?(?:in|out)", "emergency", "sos\\b", "call\\b", "dial", "send", "share", "post\\b", "publish", "submit",
  "pay", "buy", "purchas", "order", "checkout", "subscri", "donat", "imei",
].join("|") + ")";
