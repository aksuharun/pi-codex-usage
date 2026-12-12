# Pi Codex Usage

Check how much ChatGPT Codex quota you have left without leaving [Pi](https://pi.dev/). The extension uses the OpenAI Codex account signed in to Pi, not the account configured in the Codex CLI.

## Features

- `/codex-usage` shows remaining percentages and reset times, plus plan, additional quotas, code-review limits, and credits when reported by ChatGPT.
- Custom footers can show a compact label such as `Codex usage: 5h 87% | 7d 98%` on an existing row. The extension does not replace Pi’s footer or add a line.

## Installation

Requires Pi 1.10.0 or newer and a ChatGPT OAuth login for OpenAI Codex in Pi. If needed, select OpenAI Codex from `/login`.

```sh
pi install git:github.com/aksuharun/pi-codex-usage
```

Restart Pi or run `/reload`. If you already have a loose-file copy of the extension, remove that copy from Pi’s extension directory before installing the package to avoid loading it twice.

## Usage

In Pi, run:

```text
/codex-usage
```

The command also works while another provider is selected. Without a compatible custom footer, usage is checked only on demand.

### Custom footer integration

Listen for `codex-usage:footer` on `pi.events`, then emit `codex-usage:footer-request` to opt the current session into automatic refresh and request the current label. The update payload is a string or `undefined` (hide the label). Unsubscribe when the footer is disposed.

After a footer opts in, the extension checks when Codex is selected, on a five-minute timer, and after a response finishes if at least one minute has passed since the last successful check. Quotas are snapshots of the current login; use `/codex-usage` or reload after changing accounts to refresh immediately. Automatic failures hide the label and back off. `PI_OFFLINE` disables both manual and automatic checks.

## Credential handling

The extension resolves OAuth through Pi and sends the access token and Codex account ID only to `GET https://chatgpt.com/backend-api/wham/usage`. It refuses custom Codex origins, does not follow redirects, and does not read credential files directly, store quota history, or send usage data to a third party. The detailed command displays ChatGPT-provided plan and quota names after filtering them for terminal safety. The endpoint is internal to ChatGPT; changes to its availability or response format may break the extension.

## Contributing

Fork the repository, create a branch, and open a pull request. Run `npm test` with Node.js 22.20 or later. The tests use synthetic OAuth credentials and do not contact ChatGPT.

## License

Distributed under the MIT License. See [LICENSE](LICENSE).
