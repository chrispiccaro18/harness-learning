-- Headless JSONL stdio bridge for PATH//HACK (`~/projects/love/spygame`).
--
-- Launched from the spygame repo root via its cached LuaJIT binary:
--   .harness-lua/bin/luajit /path/to/envs/spygame/bridge.lua
--
-- Speaks one JSON object per line on stdin/stdout (see `envs/spygame/protocol.ts`).
-- Redirects Lua's `print` to stderr so game/harness log lines never corrupt stdout.

local real_stdout = io.stdout
local real_stderr = io.stderr

-- Keep stdout strictly reserved for JSONL protocol responses.
print = function(...)
  local parts = {}
  local n = select("#", ...)
  for i = 1, n do
    parts[i] = tostring(select(i, ...))
  end
  real_stderr:write(table.concat(parts, "\t") .. "\n")
  real_stderr:flush()
end

-- Resolve game/ and game/tests/ relative to cwd (the spygame repo root).
package.path = "game/tests/?.lua;game/?.lua;" .. package.path

local h = require("harness")
h.presenter_pinned = false
local dbg = require("debug.commands")
local Driver = require("bot_driver")
local Run = require("app.run")
local Graph = require("map.graph")
local Encounters = require("rules.encounters")
local Census = require("debug.census")

-- ============ Minimal JSON encoder/decoder (zero external deps) ============

local json = {}

local ESCAPE_MAP = {
  ['"'] = '\\"',
  ['\\'] = '\\\\',
  ['\b'] = '\\b',
  ['\f'] = '\\f',
  ['\n'] = '\\n',
  ['\r'] = '\\r',
  ['\t'] = '\\t',
}

local function escape_str(s)
  return '"' .. s:gsub('[%z\1-\31\\"]', function(c)
    return ESCAPE_MAP[c] or string.format("\\u%04x", c:byte())
  end) .. '"'
end

local function is_array(t)
  local count = 0
  local max_idx = 0
  for k, _ in pairs(t) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      return false
    end
    if k > max_idx then max_idx = k end
    count = count + 1
  end
  return max_idx == count
end

function json.encode(val)
  local tv = type(val)
  if val == nil then
    return "null"
  elseif tv == "boolean" then
    return val and "true" or "false"
  elseif tv == "number" then
    if val ~= val or val == math.huge or val == -math.huge then
      return "null"
    end
    return tostring(val)
  elseif tv == "string" then
    return escape_str(val)
  elseif tv == "table" then
    if val.__json_array then
      local out = {}
      for i = 1, #val do
        out[i] = json.encode(val[i])
      end
      return "[" .. table.concat(out, ",") .. "]"
    end
    local empty = next(val) == nil
    if empty then return "{}" end
    if is_array(val) then
      local out = {}
      for i = 1, #val do
        out[i] = json.encode(val[i])
      end
      return "[" .. table.concat(out, ",") .. "]"
    end
    local keys = {}
    for k, _ in pairs(val) do
      if type(k) == "string" then keys[#keys + 1] = k end
    end
    table.sort(keys)
    local out = {}
    for _, k in ipairs(keys) do
      out[#out + 1] = escape_str(k) .. ":" .. json.encode(val[k])
    end
    return "{" .. table.concat(out, ",") .. "}"
  end
  return "null"
end

local function decode_error(str, idx, msg)
  error(string.format("JSON decode error at %d: %s (near %q)", idx, msg, str:sub(idx, idx + 20)))
end

local function skip_ws(str, idx)
  local _, e = str:find("^[ \t\r\n]*", idx)
  return (e or idx - 1) + 1
end

local parse_value

local function parse_string(str, idx)
  idx = idx + 1 -- skip opening quote
  local buf = {}
  while idx <= #str do
    local c = str:sub(idx, idx)
    if c == '"' then
      return table.concat(buf), idx + 1
    elseif c == "\\" then
      local nxt = str:sub(idx + 1, idx + 1)
      if nxt == '"' or nxt == "\\" or nxt == "/" then
        buf[#buf + 1] = nxt; idx = idx + 2
      elseif nxt == "b" then buf[#buf + 1] = "\b"; idx = idx + 2
      elseif nxt == "f" then buf[#buf + 1] = "\f"; idx = idx + 2
      elseif nxt == "n" then buf[#buf + 1] = "\n"; idx = idx + 2
      elseif nxt == "r" then buf[#buf + 1] = "\r"; idx = idx + 2
      elseif nxt == "t" then buf[#buf + 1] = "\t"; idx = idx + 2
      elseif nxt == "u" then
        local hex = str:sub(idx + 2, idx + 5)
        local code = tonumber(hex, 16)
        if not code then decode_error(str, idx, "invalid unicode escape") end
        if code < 128 then
          buf[#buf + 1] = string.char(code)
        elseif code < 2048 then
          buf[#buf + 1] = string.char(192 + math.floor(code / 64), 128 + (code % 64))
        else
          buf[#buf + 1] = string.char(
            224 + math.floor(code / 4096),
            128 + (math.floor(code / 64) % 64),
            128 + (code % 64)
          )
        end
        idx = idx + 6
      else
        decode_error(str, idx, "invalid escape \\" .. nxt)
      end
    else
      buf[#buf + 1] = c
      idx = idx + 1
    end
  end
  decode_error(str, idx, "unterminated string")
end

local function parse_number(str, idx)
  local s, e = str:find("^%-?%d+%.?%d*[eE]?[%+%-]?%d*", idx)
  if not s then decode_error(str, idx, "invalid number") end
  local n = tonumber(str:sub(s, e))
  if not n then decode_error(str, idx, "invalid number") end
  return n, e + 1
end

local function parse_array(str, idx)
  idx = skip_ws(str, idx + 1)
  local arr = {}
  if str:sub(idx, idx) == "]" then return arr, idx + 1 end
  while true do
    local val
    val, idx = parse_value(str, idx)
    arr[#arr + 1] = val
    idx = skip_ws(str, idx)
    local c = str:sub(idx, idx)
    if c == "]" then return arr, idx + 1 end
    if c ~= "," then decode_error(str, idx, "expected ',' or ']'") end
    idx = skip_ws(str, idx + 1)
  end
end

local function parse_object(str, idx)
  idx = skip_ws(str, idx + 1)
  local obj = {}
  if str:sub(idx, idx) == "}" then return obj, idx + 1 end
  while true do
    if str:sub(idx, idx) ~= '"' then decode_error(str, idx, "expected string key") end
    local key
    key, idx = parse_string(str, idx)
    idx = skip_ws(str, idx)
    if str:sub(idx, idx) ~= ":" then decode_error(str, idx, "expected ':'") end
    local val
    val, idx = parse_value(str, skip_ws(str, idx + 1))
    obj[key] = val
    idx = skip_ws(str, idx)
    local c = str:sub(idx, idx)
    if c == "}" then return obj, idx + 1 end
    if c ~= "," then decode_error(str, idx, "expected ',' or '}'") end
    idx = skip_ws(str, idx + 1)
  end
end

parse_value = function(str, idx)
  idx = skip_ws(str, idx)
  local c = str:sub(idx, idx)
  if c == '"' then return parse_string(str, idx)
  elseif c == "{" then return parse_object(str, idx)
  elseif c == "[" then return parse_array(str, idx)
  elseif c == "t" and str:sub(idx, idx + 3) == "true" then return true, idx + 4
  elseif c == "f" and str:sub(idx, idx + 4) == "false" then return false, idx + 5
  elseif c == "n" and str:sub(idx, idx + 3) == "null" then return nil, idx + 4
  else return parse_number(str, idx)
  end
end

function json.decode(str)
  local val, idx = parse_value(str, 1)
  idx = skip_ws(str, idx)
  if idx <= #str then decode_error(str, idx, "trailing characters") end
  return val
end

local function jarray(t)
  t = t or {}
  t.__json_array = true
  return t
end

-- ============ Session state & observation builder ============

local session = {
  seed = 0,
  script = {},
}

local function exec_cmd(line)
  session.script[#session.script + 1] = line
  return dbg.execute(line, { step = h.run })
end

local function build_fight_view()
  if G.STATE ~= "fight" or not G.hand_area then return nil end
  local v = Driver.view()
  local hand = jarray()
  for i, c in ipairs(v.hand or {}) do
    local play = jarray()
    for j, tok in ipairs(c.play or {}) do
      play[j] = { type = tok.type, value = tok.value }
    end
    local queue = jarray()
    for j, tok in ipairs(c.queue or {}) do
      queue[j] = { type = tok.type, value = tok.value }
    end
    hand[i] = {
      uid = c.uid,
      id = c.id,
      affordable = c.affordable and true or false,
      top_energy = c.top_energy or 0,
      bottom_energy = c.bottom_energy or 0,
      play = play,
      queue = queue,
    }
  end
  local coach_blocking = false
  if G.COACH and G.COACH.blocking then
    coach_blocking = (G.COACH.blocking("end_turn") or G.COACH.blocking("discard")) and true or false
  end
  return {
    turn = v.turn or 0,
    energy = v.energy or 0,
    security_response = v.security_response or 0,
    progress_pool = v.progress_pool,
    threat_pool = v.threat_pool,
    hack = v.hack,
    security = v.security,
    queue_depth = v.queue_depth or 0,
    hand = hand,
    coach_blocking = coach_blocking,
  }
end

local function build_map_view()
  if G.STATE ~= "map" or not G.RUN or not G.RUN.map or not G.RUN.map.graph then return nil end
  local graph = G.RUN.map.graph
  local moves = Graph.moves_from(G.RUN.map)
  local nodes = jarray()
  for i, id in ipairs(moves or {}) do
    local node = graph.nodes[id]
    local kind = Encounters.kind_of(graph, id)
    nodes[i] = {
      id = id,
      row = node and node.row or 0,
      col = node and node.col or 0,
      kind = tostring(kind),
      is_fight = Encounters.is_fight(kind) and true or false,
    }
  end
  return {
    nodes = nodes,
    relics = #((G.RUN and G.RUN.relics) or {}),
    deck_size = #((G.RUN and G.RUN.deck) or {}),
    security_response = (G.RUN and G.RUN.security_response) or 0,
  }
end

local function build_screen_options()
  local options = jarray()
  if G.STATE == "reward" then
    local Unlock = require("app.unlock")
    local Reward = require("app.reward")
    if Unlock.is_open() then
      options[#options + 1] = { id = "unlock_continue", label = "Continue" }
    elseif Reward.is_open() and Reward.step == "card" then
      options[#options + 1] = { id = "back", label = "Back" }
      local cards = (Reward.area and Reward.area.cards) or {}
      for i = 1, #cards do
        options[#options + 1] = {
          id = "take",
          index = i,
          label = tostring(cards[i].def and cards[i].def.id or i),
        }
      end
    elseif Reward.is_open() then
      if Reward.card_row and not Reward.card_row:is_disabled() then
        options[#options + 1] = { id = "card", label = "Card Reward" }
      end
      if Reward.relic_row and not Reward.relic_row:is_disabled() then
        options[#options + 1] = { id = "relic", label = "Relic Reward" }
      end
      options[#options + 1] = { id = "continue", label = "Continue" }
    end
  end
  return options
end

local function build_observation()
  return {
    surface = "headless",
    screen = tostring(G.STATE or "unknown"),
    run_result = G.RUN and G.RUN.result or nil,
    seed = session.seed,
    frame = (G.FRAMES and G.FRAMES.MOVE) or 0,
    quiet = Driver.quiet() and true or false,
    fight = build_fight_view(),
    map = build_map_view(),
    options = build_screen_options(),
    screenshot = nil,
  }
end

local function build_snapshot()
  local snap = Driver.snapshot("snapshot", "requested")
  local oracle = Driver.oracle()
  local timeline = jarray()
  for i, line in ipairs(snap.timeline or {}) do
    timeline[i] = line
  end
  local script = jarray()
  for i, line in ipairs(session.script) do
    script[i] = line
  end
  return {
    frame = snap.frame or 0,
    turn = snap.turn,
    state = tostring(snap.state or G.STATE),
    queues = tostring(snap.queues or ""),
    timeline = timeline,
    oracle_finding = oracle and { kind = tostring(oracle.kind), detail = tostring(oracle.detail) } or nil,
    script = script,
  }
end

-- ============ Request handlers ============

local function handle_start(req)
  local seed = tonumber(req.seed) or 1
  local mode = req.mode or "fight"
  local row = tonumber(req.row) or 1
  local kind = req.kind or "fight"
  local debug_flag = (req.debug ~= false)

  h.debug_default = debug_flag
  h.reset()
  dbg.reset()
  session.seed = seed
  session.script = {}

  if req.profile then
    local deck, raw_row = tostring(req.profile):match("^%s*([%w_]+)%s*:%s*(%d+)%s*$")
    if not deck or not raw_row then
      return false, "profile must be '<deck>:<row>'"
    end
    G.PROGRESS = Census.implied_profile(deck, tonumber(raw_row))
  end

  G.RNG.set_seed(seed)
  session.script[#session.script + 1] = string.format("seed %d", seed)
  Run.start_new(req.deck)
  session.script[#session.script + 1] = req.deck and ("run new " .. tostring(req.deck)) or "run new"

  if not Driver.step_until(function() return G.STATE == "map" and Driver.quiet() end, 10000) then
    return false, "start_new never reached quiet map state"
  end

  if mode == "fight" then
    local line = string.format("map enter %d %s", row, kind)
    local ok, msg = exec_cmd(line)
    if not ok then
      return false, string.format("%s failed: %s", line, tostring(msg))
    end
    if not Driver.step_until(function()
      return G.STATE == "fight" and G.RUN and G.RUN.fight and (G.RUN.fight.turn or 0) >= 1 and Driver.quiet()
    end, Driver.DEFAULTS.open_frames) then
      return false, "fight never dealt turn 1 and settled (state=" .. tostring(G.STATE) .. ")"
    end
  end

  return true, { state = build_observation() }
end

local function handle_act(req)
  local action = req.action
  if type(action) ~= "table" or type(action.kind) ~= "string" then
    return false, "act requires an action object with string 'kind'"
  end

  local kind = action.kind
  if kind == "wait" then
    local frames = tonumber(action.frames) or 1
    h.run(frames)
    local settled = Driver.step_until(Driver.quiet, Driver.DEFAULTS.quiet_frames)
    return true, {
      state = build_observation(),
      result = { dispatched = true, settled = settled, message = "waited" },
    }
  end

  if kind == "play" or kind == "discard" then
    if G.STATE ~= "fight" then
      return false, "cannot " .. kind .. " outside fight (state=" .. tostring(G.STATE) .. ")"
    end
    local uid = tonumber(action.uid)
    if not uid then return false, kind .. " requires numeric uid" end
    if G.COACH and G.COACH.blocking and (G.COACH.blocking("end_turn") or G.COACH.blocking("discard")) then
      exec_cmd("coach dismiss")
    end
    local line = string.format("hand %d %s", uid, kind)
    local ok, msg = exec_cmd(line)
    local settled = Driver.step_until(function() return G.STATE ~= "fight" or Driver.quiet() end, Driver.DEFAULTS.quiet_frames)
    if not ok then
      return false, tostring(msg or (line .. " refused"))
    end
    if G.STATE ~= "fight" then
      Driver.step_until(Driver.quiet, Driver.DEFAULTS.exit_frames)
    end
    return true, {
      state = build_observation(),
      result = { dispatched = true, command = line, message = msg and tostring(msg) or nil, settled = settled },
    }
  end

  if kind == "end_turn" then
    if G.STATE ~= "fight" then
      return false, "cannot end_turn outside fight (state=" .. tostring(G.STATE) .. ")"
    end
    if G.COACH and G.COACH.blocking and G.COACH.blocking("end_turn") then
      exec_cmd("coach dismiss")
    end
    local prev_turn = (G.RUN and G.RUN.fight and G.RUN.fight.turn) or 0
    local ok, msg = exec_cmd("end_turn")
    if not ok then
      return false, tostring(msg or "end_turn refused")
    end
    local settled = Driver.step_until(function()
      return G.STATE ~= "fight" or (G.RUN.fight and (G.RUN.fight.turn or 0) > prev_turn and Driver.quiet())
    end, Driver.DEFAULTS.turn_frames)
    if G.STATE ~= "fight" then
      Driver.step_until(Driver.quiet, Driver.DEFAULTS.exit_frames)
    end
    return true, {
      state = build_observation(),
      result = { dispatched = true, command = "end_turn", message = msg and tostring(msg) or nil, settled = settled },
    }
  end

  if kind == "pick_node" then
    if G.STATE ~= "map" then
      return false, "cannot pick_node outside map (state=" .. tostring(G.STATE) .. ")"
    end
    local node_id = tonumber(action.node_id)
    if not node_id then return false, "pick_node requires numeric node_id" end
    local line = string.format("map click %d", node_id)
    local ok, msg = exec_cmd(line)
    if not ok then return false, tostring(msg or (line .. " failed")) end
    local settled = Driver.step_until(function()
      if G.STATE == "fight" then
        return G.RUN.fight and (G.RUN.fight.turn or 0) >= 1 and Driver.quiet()
      end
      return G.STATE ~= "map" and Driver.quiet()
    end, Driver.DEFAULTS.open_frames)
    return true, {
      state = build_observation(),
      result = { dispatched = true, command = line, message = msg and tostring(msg) or nil, settled = settled },
    }
  end

  if kind == "cmd" then
    if type(action.line) ~= "string" or action.line == "" then
      return false, "cmd requires non-empty string 'line'"
    end
    local ok, msg = exec_cmd(action.line)
    local settled = Driver.step_until(Driver.quiet, Driver.DEFAULTS.quiet_frames)
    if not ok then return false, tostring(msg or "cmd failed") end
    return true, {
      state = build_observation(),
      result = { dispatched = true, command = action.line, message = msg and tostring(msg) or nil, settled = settled },
    }
  end

  if kind == "click" or kind == "drag" or kind == "key" then
    return false, "raw input '" .. kind .. "' requires the live LÖVE backend (Surface C)"
  end

  return false, "unsupported action kind: " .. tostring(kind)
end

-- ============ Main JSONL loop ============

local function send(tbl)
  real_stdout:write(json.encode(tbl) .. "\n")
  real_stdout:flush()
end

for line in io.stdin:lines() do
  if line:match("%S") then
    local ok_dec, req = pcall(json.decode, line)
    if not ok_dec or type(req) ~= "table" then
      send({ id = -1, ok = false, error = "invalid request JSON: " .. tostring(req) })
    else
      local id = tonumber(req.id) or 0
      local op = req.op
      if op == "quit" then
        send({ id = id, ok = true, state = build_observation() })
        break
      elseif op == "observe" then
        send({ id = id, ok = true, state = build_observation() })
      elseif op == "snapshot" then
        send({ id = id, ok = true, state = build_observation(), snapshot = build_snapshot() })
      elseif op == "start" then
        local ok_call, ok_op, payload = pcall(handle_start, req)
        if not ok_call then
          send({ id = id, ok = false, error = tostring(ok_op), state = build_observation() })
        elseif not ok_op then
          send({ id = id, ok = false, error = tostring(payload), state = build_observation() })
        else
          send({ id = id, ok = true, state = payload.state })
        end
      elseif op == "act" then
        local ok_call, ok_op, payload = pcall(handle_act, req)
        if not ok_call then
          send({ id = id, ok = false, error = tostring(ok_op), state = build_observation() })
        elseif not ok_op then
          send({ id = id, ok = false, error = tostring(payload), state = build_observation() })
        else
          send({ id = id, ok = true, state = payload.state, result = payload.result })
        end
      else
        send({ id = id, ok = false, error = "unknown op: " .. tostring(op) })
      end
    end
  end
end
