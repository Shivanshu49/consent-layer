# The fix for the tool manager of AIOS

Nobody opened this pull request yet. [`aios-tool-manager.patch`](./aios-tool-manager.patch) is for `agiresearch/AIOS` at commit `292d98f78c835499df18cdb6de6325bba1895862` (2026-07-20). [`test.sh`](../test.sh) checks on each run that the patch applies, that its tests fail without the fix and that they pass with it.

1. Fork AIOS and make a branch from `main`.
2. Run `git apply --3way <path>/aios-tool-manager.patch`.
3. Run `python -m unittest tests.modules.tool.test_tool`.
4. Commit, push, and open the pull request with the title and the text below.

The file `LICENSE` of AIOS is empty at that commit, and its README names no license. Ask the maintainers which license counts for a contribution before you open it.

## Title

```text
fix(tool): let agents call tools again, run every call of a request, and release a tool after an error
```

## Text

```markdown
### Problem

`POST /query` with `query_type: "tool"` always fails with status 500: `'ToolQuery' object has no attribute 'params'`. So `call_tool()` of Cerebrum never gets to the tool manager.

`ToolManager.address_request` has these bugs:

1. The `return` is inside the loop. If a request has several tool calls, only the first one runs. The agent does not hear about the others.
2. `tool_conflict_map.pop` does not run if the tool raises. The tool then stays in the map. Each later call of it falls through the loop, and `address_request` returns `None` instead of a `ToolResponse`, until the kernel restarts.
3. The lock is held while the tool runs. So the map never sees a conflict: a second call waits for the lock, and so does each call of another tool.
4. `ToolResponse.response_message` takes only text. If a tool returns a dict, the response fails validation after the tool ran, and the agent gets "Tool calling error". It can then call the tool again.

To see 2, call a tool that raises, and then call it again.

### Change

- `/query` passes `tool_calls` on.
- Each tool call of a request runs. One call has the same response as before. Several calls get a JSON list with one entry for each, in the form that the docstring of `ToolResponse` in Cerebrum shows. The status code is 207 if one of them failed.
- The lock covers only the map, and a `finally` takes the tool out of it.
- If the tool already runs, the response is an error that says so.
- A result that is not text becomes JSON. If JSON cannot hold it, it becomes `str(result)`.

The scheduler runs tool calls in one thread, so nothing runs at the same time that did not before.

### Tests

`tests/modules/tool/test_tool.py` was empty. It now has five tests with fake tools. They need no kernel, no tool hub and no key. Four of them fail without the change. The change of `/query` has no test, because `runtime.launch` imports the whole kernel. I ran `handle_query` alone, with the real `ToolQuery`, before and after it.
```
