# SitePort Guard

SitePort Guard is an open-source Codex skill for Windows and Linux. It helps your coding assistant catch regressions introduced by AI edits, fix the cause, and verify the repair.

The assistant runs trusted local tests before and after each change. When a new failure appears, Guard reports a stable failure ID and the test line when available. The assistant checks whether its edit caused the failure, applies a targeted fix, and reruns the affected tests.

Guard also checks whether the Node.js test runner verifies TLS certificates and requires TLS 1.2 or higher. Other security checks depend on your project's tests.

## Try it

Copy the `siteport-guard` folder into `~/.agents/skills/` on Linux or `%USERPROFILE%\.agents\skills\` on Windows. Use Node.js 24 and a coding agent with local access to your project.

> Use $siteport-guard while editing this project. Alert me to new test failures, fix regressions caused by your changes, and rerun the tests to verify each fix.

Tracking lasts for the current coding session. The local reporter omits test names, raw output and error messages from its summary.

[MIT License](LICENSE)
