-- :Lint stop|start [filetype...] | status
-- Session-only toggle for nvim-lint, globally or per filetype.

local all_disabled = false
local disabled_ft = {}
local wrapped = false

local function is_blocked(ft)
  if all_disabled then
    return true
  end
  if ft == nil or ft == "" then
    return false
  end
  if disabled_ft[ft] then
    return true
  end
  for _, part in ipairs(vim.split(ft, ".", { plain = true })) do
    if disabled_ft[part] then
      return true
    end
  end
  return false
end

local function ensure_wrapped()
  if wrapped then
    return
  end
  local lint = require("lint")
  local orig = lint.try_lint
  lint.try_lint = function(names, opts)
    if is_blocked(vim.bo.filetype) then
      return
    end
    return orig(names, opts)
  end
  wrapped = true
end

local function notify(msg, level)
  vim.notify(msg, level or vim.log.levels.INFO, { title = "nvim-lint" })
end

local function sorted_keys(t, skip)
  local keys = {}
  for k in pairs(t) do
    if not (skip and skip[k]) then
      table.insert(keys, k)
    end
  end
  table.sort(keys)
  return keys
end

local function clear(bufnrs)
  local lint = require("lint")
  local seen = {}
  for _, names in pairs(lint.linters_by_ft) do
    for _, name in ipairs(names) do
      if not seen[name] then
        seen[name] = true
        local ns = lint.get_namespace(name)
        if ns then
          if bufnrs == nil then
            vim.diagnostic.reset(ns)
          else
            for _, b in ipairs(bufnrs) do
              vim.diagnostic.reset(ns, b)
            end
          end
        end
      end
    end
  end
end

local function relint()
  pcall(vim.api.nvim_exec_autocmds, "BufWritePost", { group = "nvim-lint", buffer = 0 })
end

local function handler(opts)
  ensure_wrapped()
  local sub = opts.fargs[1]
  local fts = vim.list_slice(opts.fargs, 2)

  if sub == "stop" then
    if #fts == 0 then
      all_disabled = true
      clear(nil)
      notify("Lint stopped (all filetypes)")
      return
    end
    for _, ft in ipairs(fts) do
      disabled_ft[ft] = true
    end
    local bufs = {}
    for _, b in ipairs(vim.api.nvim_list_bufs()) do
      if vim.api.nvim_buf_is_loaded(b) and is_blocked(vim.bo[b].filetype) then
        table.insert(bufs, b)
      end
    end
    clear(bufs)
    notify("Lint stopped for: " .. table.concat(fts, ", "))
  elseif sub == "start" then
    if #fts == 0 then
      all_disabled = false
      disabled_ft = {}
      relint()
      notify("Lint started (all filetypes)")
      return
    end
    for _, ft in ipairs(fts) do
      disabled_ft[ft] = nil
    end
    relint()
    notify("Lint started for: " .. table.concat(fts, ", "))
    if all_disabled then
      notify("Lint is stopped for all filetypes; run :Lint start", vim.log.levels.WARN)
    end
  elseif sub == "status" or sub == nil then
    local stopped = sorted_keys(disabled_ft)
    local ft = vim.bo.filetype
    notify(table.concat({
      "Lint: " .. (all_disabled and "stopped" or "running"),
      "Stopped filetypes: " .. (#stopped > 0 and table.concat(stopped, ", ") or "none"),
      "Current filetype: " .. ft .. (is_blocked(ft) and " (stopped)" or ""),
    }, "\n"))
  else
    notify("Lint: unknown subcommand '" .. sub .. "' (use stop, start, status)", vim.log.levels.ERROR)
  end
end

local function complete(arglead, cmdline)
  local args = vim.split(vim.trim(cmdline), "%s+")
  -- args[1] is the command name; a trailing space means a new argument starts.
  local typed = #args - 1
  if arglead == "" and cmdline:match("%s$") then
    typed = typed + 1
  end
  local candidates
  if typed <= 1 then
    candidates = { "start", "status", "stop" }
  elseif args[2] == "stop" then
    candidates = sorted_keys(require("lint").linters_by_ft, { ["*"] = true, ["_"] = true })
  elseif args[2] == "start" then
    candidates = sorted_keys(disabled_ft)
  else
    return {}
  end
  return vim.tbl_filter(function(item)
    return vim.startswith(item, arglead)
  end, candidates)
end

return {
  {
    "mfussenegger/nvim-lint",
    init = function()
      if package.loaded["lint"] then
        ensure_wrapped()
      else
        vim.api.nvim_create_autocmd("User", {
          pattern = "LazyLoad",
          group = vim.api.nvim_create_augroup("lint-toggle", { clear = true }),
          callback = function(ev)
            if ev.data == "nvim-lint" then
              ensure_wrapped()
              return true
            end
          end,
        })
      end

      vim.api.nvim_create_user_command("Lint", handler, {
        nargs = "*",
        complete = complete,
        desc = "Stop/start nvim-lint globally or per filetype",
      })
    end,
  },
}
