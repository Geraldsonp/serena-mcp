# Serena MCP Extension

A Pi extension that exposes Serena MCP tools as native Pi tools via Streamable HTTP.

## Features

- Streamable HTTP transport for MCP calls.
- Auto-started Serena MCP server scoped to the current project.
- Project-local auto-load via `.pi/extensions/serena-mcp`.
- Output truncation aligned with Pi defaults.
- Reset tool for reconnecting the MCP client.

## Installation

The extension can be auto-loaded from a project-local `.pi/extensions/serena-mcp` directory or loaded directly with:

```bash
pi -e /home/gperez/.pi/serena-mcp/index.ts
```

## Configuration

No configuration is required for the default workflow. The extension starts a local
Serena MCP server for the current project and connects to it automatically.

**Requirement:** `uvx` must be available on your PATH (the extension runs `uvx --from git+https://github.com/oraios/serena serena ...`).

### Defaults

- **Timeout:** 20 seconds per request. Override by passing `timeout` (seconds) to tool calls.
- **Truncation:** 50KB or 2000 lines (Pi defaults).

## Tools

Native tools exposed in Pi:

- `find_symbol`
- `find_referencing_symbols`
- `insert_after_symbol`
- `replace_symbol_body`
- `read_file`
- `serena_list_tools` (lists available Serena tools)
- `serena_mcp_reset` (resets the MCP client connection)

## Error Handling

- Server start or connection failures return `Serena MCP error: ...`.
- Request cancellation returns `Request cancelled.` with `isError: true`.

## Usage Examples

```text
find_symbol {
  "name_path_pattern": "MyClass/myMethod",
  "relative_path": "src",
  "include_body": false
}
```

```text
read_file {
  "relative_path": "src/index.ts",
  "start_line": 0,
  "end_line": 200
}
```

```text
replace_symbol_body {
  "name_path": "MyClass/myMethod",
  "relative_path": "src/my_class.ts",
  "body": "def myMethod(self):\n    pass"
}
```

## Notes

- The extension starts the Serena MCP server automatically (context: `default`) and activates the current
  project (if the tool is available) on session start.
- Tool parameter details:
  - `find_symbol`: name_path_pattern, depth, relative_path, include_body, include_kinds, exclude_kinds, substring_matching, max_answer_chars
  - `find_referencing_symbols`: name_path, relative_path, include_kinds, exclude_kinds, max_answer_chars
  - `insert_after_symbol`: name_path, relative_path, body
  - `replace_symbol_body`: name_path, relative_path, body
  - `read_file`: relative_path, start_line (0-based), end_line (0-based), max_answer_chars
