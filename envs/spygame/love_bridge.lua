-- Live rendered LÖVE JSONL bridge for PATH//HACK (Surfaces B & C).
--
-- Loaded via the dev-only hook in `~/projects/love/spygame/game/main.lua`:
--   SPYGAME_BRIDGE_PORT=<port> love game --bridge /path/to/envs/spygame/love_bridge.lua
--
-- Connects over localhost TCP (`127.0.0.1:$SPYGAME_BRIDGE_PORT`) using LÖVE's
-- built-in LuaSocket so game stdout/stderr logs never collide with JSONL traffic.
-- Runs non-blocking inside `love.update` via `M.tick(dt)`.

local socket = require("socket")
local Graph = require("map.graph")
local Encounters = require("rules.encounters")
local Run = require("app.run")
local Coach = require("app.coach")
local FightExit = require("fight.fight_exit")
local Progression = require("rules.progression")
local DebugCommands = require("debug.commands")
local Profile = require("save.profile")
local SaveFight = require("save.fight")
local Settings = require("lib.settings")

local M = {}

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
    if next(val) == nil then return "{}" end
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
  error(string.format("JSON decode error at %d: %s", idx, msg))
end

local function skip_ws(str, idx)
  local _, e = str:find("^[ \t\r\n]*", idx)
  return (e or idx - 1) + 1
end

local parse_value

local function parse_string(str, idx)
  idx = idx + 1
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

-- ============ Bridge state ============

local ctx = nil
local sock = nil
local recv_buf = ""
local active_flag = false
local session = {
  seed = 0,
  script = {},
  preserve_coach = false,
  saved_intro_stage = nil,
}

local function restore_intro_stage()
  if session.saved_intro_stage ~= nil then
    pcall(Settings.set, "intro_stage", session.saved_intro_stage)
    session.saved_intro_stage = nil
  end
end

-- Current in-flight async job (glide, input sequence, wait_until, screenshot).
local job = nil

local function quiet()
  return G.E_MANAGER and G.E_MANAGER:all_queues_empty() and true or false
end

-- In `fresh` / tutorial mode (`preserve_coach`), the tutorial intentionally
-- pauses on `*_held` condition events (`begin_turn_draw_held`,
-- `end_turn_reform_held`, `end_turn_deal_held`) while waiting for the player
-- to read/click a tutorial prompt. Treat that as settled once every non-empty
-- queue is blocked at its head on a started `*_held` condition.
local function only_tutorial_hold()
  if not session.preserve_coach then return false end
  if not (G.E_MANAGER and G.E_MANAGER.queues) then return false end
  local saw_hold = false
  for _, q in pairs(G.E_MANAGER.queues) do
    local head = q[1]
    if head then
      local src = tostring(head.source or "")
      if head.trigger == "condition" and head.started and src:sub(-5) == "_held" then
        saw_hold = true
      else
        return false
      end
    end
  end
  return saw_hold
end

local function coach_pending_empty()
  return not (Coach and Coach._pending and #Coach._pending > 0)
end

local function settled_for_input(frames)
  if not coach_pending_empty() then return false end
  if quiet() then return true end
  if (frames or 0) >= 30 and only_tutorial_hold() then return true end
  return false
end

local function send(tbl)
  if not sock then return end
  local line = json.encode(tbl) .. "\n"
  sock:settimeout(5)
  sock:send(line)
  sock:settimeout(0)
end

local function exec_cmd(line)
  session.script[#session.script + 1] = line
  return ctx.execute(line)
end

-- ============ Observation & snapshot builders ============

local function row_of(spec)
  local out = jarray()
  for i, t in ipairs(spec or {}) do
    out[i] = { type = t.type, value = t.value or 1 }
  end
  return out
end

local function fight_exiting()
  return FightExit and FightExit.is_latched and FightExit.is_latched() and true or false
end

local function build_fight_view()
  if G.STATE ~= "fight" or not G.hand_area or fight_exiting() then return nil end
  local hand = jarray()
  for i, card in ipairs(G.hand_area.cards or {}) do
    local def = card.def or {}
    hand[i] = {
      uid = card.uid,
      id = tostring(def.id or ""),
      affordable = card:can_afford("play") and true or false,
      top_energy = card:play_cost(),
      bottom_energy = def.bottomEnergy or 0,
      play = row_of(def.play),
      queue = row_of(def.queue),
    }
  end
  local hack, sr = G.hack_progress, G.security_response
  local coach_blocking = false
  if G.COACH and G.COACH.blocking then
    coach_blocking = (G.COACH.blocking("end_turn") or G.COACH.blocking("discard")) and true or false
  end
  return {
    turn = (G.RUN and G.RUN.fight and G.RUN.fight.turn) or 0,
    energy = G.energy_pool and G.energy_pool:count() or 0,
    security_response = (G.RUN and G.RUN.security_response) or 0,
    progress_pool = G.progress_pool and { count = G.progress_pool:count(), max = G.progress_pool.max } or nil,
    threat_pool = G.threat_pool and { count = G.threat_pool:count(), max = G.threat_pool.max } or nil,
    hack = hack and { count = hack.count or 0, max = hack.max or 0 } or nil,
    security = sr and { count = sr.count or 0, max = sr.max or 0 } or nil,
    queue_depth = G.end_turn_queue and #(G.end_turn_queue.entries or {}) or 0,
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

local function build_observation(screenshot_path)
  local w, h = ctx.window_size()
  local intro_stage = nil
  local ok_stage, cfg = pcall(Settings.get)
  if ok_stage and type(cfg) == "table" then
    intro_stage = tostring(cfg.intro_stage or "")
  end
  local coach_tips = jarray()
  if Coach and Coach.live_keys then
    local ok_tips, keys = pcall(Coach.live_keys)
    if ok_tips and type(keys) == "table" then
      for i, k in ipairs(keys) do
        coach_tips[i] = tostring(k)
      end
    end
  end
  return {
    surface = "love",
    screen = tostring(G.STATE or "unknown"),
    run_result = G.RUN and G.RUN.result or nil,
    seed = session.seed,
    frame = (G.FRAMES and G.FRAMES.MOVE) or 0,
    quiet = quiet(),
    fight = build_fight_view(),
    map = build_map_view(),
    options = build_screen_options(),
    intro_stage = intro_stage,
    coach_tips = coach_tips,
    screenshot = screenshot_path or nil,
    window = { width = w, height = h },
  }
end

local function run_oracle()
  local ok, data = pcall(Profile.pack)
  if not ok then return { kind = "oracle_pack_refused", detail = tostring(data) } end
  local okI, reason = Profile.check_invariants(data)
  if not okI then return { kind = "oracle_invariant", detail = tostring(reason) } end
  -- Once FightExit latches (including tutorial F3's untouched SIMULATION diorama),
  -- fight_exit sweeps the board zones offstage before clearing G.RUN.fight.
  if G.STATE == "fight" and G.RUN and G.RUN.fight and not fight_exiting() then
    local okF, fight = pcall(SaveFight.pack)
    if not okF then return { kind = "oracle_fight_pack_refused", detail = tostring(fight) } end
    if fight and data.run then
      local okC, why = SaveFight.check(fight, data.run)
      if not okC then return { kind = "oracle_fight_check", detail = tostring(why) } end
    end
  end
  return nil
end

local function build_snapshot()
  local timeline = jarray()
  if G.E_MANAGER and G.E_MANAGER.recent_timeline then
    for _, row in ipairs(G.E_MANAGER:recent_timeline()) do
      timeline[#timeline + 1] = string.format("%-7s %-30s q=%-10s trig=%s",
        tostring(row.phase), tostring(row.source), tostring(row.queue), tostring(row.trigger))
    end
  end
  local script = jarray()
  for i, line in ipairs(session.script) do
    script[i] = line
  end
  return {
    frame = (G.FRAMES and G.FRAMES.MOVE) or 0,
    turn = G.RUN and G.RUN.fight and G.RUN.fight.turn or nil,
    state = tostring(G.STATE or "unknown"),
    queues = DebugCommands.queues_string and DebugCommands.queues_string() or "",
    timeline = timeline,
    oracle_finding = run_oracle(),
    script = script,
  }
end

-- ============ Mid-action keyframe capture helpers ============

local function init_capture_state(capture_opts)
  if type(capture_opts) ~= "table" or type(capture_opts.dir) ~= "string" or type(capture_opts.prefix) ~= "string" then
    return nil
  end
  local raw_offsets = capture_opts.offsets
  if type(raw_offsets) ~= "table" or #raw_offsets == 0 then
    raw_offsets = { 6, 18, 42, 90, 160 }
  end
  local offset_set = {}
  for _, n in ipairs(raw_offsets) do
    local num = tonumber(n)
    if num and num >= 1 then
      offset_set[math.floor(num)] = true
    end
  end
  return {
    dir = capture_opts.dir,
    prefix = capture_opts.prefix,
    offsets = offset_set,
    pre_release = capture_opts.preRelease ~= false,
    min_settle = tonumber(capture_opts.minSettleFrames) or nil,
    pending = 0,
    seq = 0,
    frames = {},
  }
end

local function snap_keyframe(cap, offset, label)
  if not cap then return end
  cap.seq = cap.seq + 1
  local idx = cap.seq
  local path = string.format("%s/%s-kf%02d-%s.png", cap.dir, cap.prefix, idx, label)
  local frame_num = (G.FRAMES and G.FRAMES.MOVE) or 0
  cap.pending = cap.pending + 1
  ctx.screenshot(path, function(ok, res)
    cap.pending = math.max(0, cap.pending - 1)
    if ok then
      cap.frames[#cap.frames + 1] = {
        seq = idx,
        frame = frame_num,
        offset = offset,
        label = label,
        path = res,
      }
    end
  end)
end

local function collect_keyframes(cap)
  if not cap or #cap.frames == 0 then return nil end
  table.sort(cap.frames, function(a, b) return a.seq < b.seq end)
  local out = jarray()
  for i, f in ipairs(cap.frames) do
    out[i] = {
      frame = f.frame,
      offset = f.offset,
      label = f.label,
      path = f.path,
    }
  end
  return out
end

-- ============ Async job completion ============

local function finish_job(j, ok, payload_or_err)
  job = nil
  if not ok then
    send({ id = j.id, ok = false, error = tostring(payload_or_err), state = build_observation(nil) })
    return
  end
  local result_tbl = payload_or_err and payload_or_err.result or nil
  if j.capture then
    local kfs = collect_keyframes(j.capture)
    if kfs then
      result_tbl = result_tbl or { dispatched = true, settled = true }
      result_tbl.keyframes = kfs
    end
  end
  if j.screenshot then
    local shot_path = j.screenshot
    job = { id = j.id, kind = "capturing" }
    ctx.screenshot(shot_path, function(s_ok, s_res)
      job = nil
      if not s_ok then
        send({ id = j.id, ok = false, error = "screenshot failed: " .. tostring(s_res), state = build_observation(nil) })
      else
        send({
          id = j.id,
          ok = true,
          state = build_observation(s_res),
          result = result_tbl,
        })
      end
    end)
    return
  end
  send({
    id = j.id,
    ok = true,
    state = build_observation(nil),
    result = result_tbl,
  })
end

-- ============ Request handlers ============

local function start_request(req)
  local id = tonumber(req.id) or 0
  local op = req.op

  if op == "quit" then
    restore_intro_stage()
    send({ id = id, ok = true, state = build_observation(nil) })
    if sock then sock:close(); sock = nil end
    active_flag = false
    ctx.quit()
    return
  end

  if op == "snapshot" then
    send({ id = id, ok = true, state = build_observation(nil), snapshot = build_snapshot() })
    return
  end

  if op == "observe" then
    if req.screenshot then
      finish_job({ id = id, screenshot = req.screenshot }, true, {})
    else
      send({ id = id, ok = true, state = build_observation(nil) })
    end
    return
  end

  if op == "start" then
    local seed = tonumber(req.seed) or 1
    local mode = req.mode or "fight"
    local row = tonumber(req.row) or 1
    local kind = req.kind or "fight"

    session.seed = seed
    session.script = {}
    if req.preserveCoach ~= nil then
      session.preserve_coach = req.preserveCoach and true or false
    else
      session.preserve_coach = (mode == "fresh")
    end

    -- Use dev scratch profile slot 0 so player saves are never touched.
    if G.SAVE and G.SAVE.cancel then pcall(G.SAVE.cancel, "bridge start") end
    exec_cmd("profile use 0")
    exec_cmd("profile reset 0 confirm")
    -- Profile.load(0) returns early when slot 0 is empty, so mirror
    -- app/profilewipe.lua and explicitly reset in-memory progression + coach
    -- tips (so `map_intro` and other coach beats fire like a brand-new player).
    pcall(Profile.load, 0)
    G.PROGRESS = Progression.blank()
    G.TIPS = Coach.blank()
    if Coach.reset then pcall(Coach.reset) end
    exec_cmd(string.format("seed %d", seed))

    if mode == "fresh" then
      if session.saved_intro_stage == nil then
        session.saved_intro_stage = Settings.get().intro_stage or ""
      end
      pcall(Settings.set, "intro_stage", "")
      G.APP.switch("cold_open")
      session.script[#session.script + 1] = "state cold_open"
      job = {
        id = id,
        kind = "wait_frames",
        remaining = 90,
        result = { dispatched = true, settled = true, message = "cold_open ready" },
      }
      return
    end

    Run.start_new(req.deck)
    session.script[#session.script + 1] = req.deck and ("run new " .. tostring(req.deck)) or "run new"

    job = {
      id = id,
      kind = "start",
      mode = mode,
      row = row,
      fight_kind = kind,
      stage = "wait_map",
      frames = 0,
      max_frames = 1200,
    }
    return
  end

  if op == "act" then
    local action = req.action
    if type(action) ~= "table" or type(action.kind) ~= "string" then
      send({ id = id, ok = false, error = "act requires action.kind", state = build_observation(nil) })
      return
    end
    local ak = action.kind
    local capture_state = init_capture_state(req.capture)

    if ak == "wait" then
      job = {
        id = id,
        kind = "wait_frames",
        remaining = math.max(1, tonumber(action.frames) or 1),
        result = { dispatched = true, settled = true, message = "waited" },
      }
      return
    end

    if ak == "play" or ak == "discard" then
      if G.STATE ~= "fight" then
        send({ id = id, ok = false, error = "cannot " .. ak .. " outside fight (state=" .. tostring(G.STATE) .. ")", state = build_observation(nil) })
        return
      end
      local uid = tonumber(action.uid)
      if not uid then
        send({ id = id, ok = false, error = ak .. " requires numeric uid", state = build_observation(nil) })
        return
      end
      if not session.preserve_coach and G.COACH and G.COACH.blocking and (G.COACH.blocking("end_turn") or G.COACH.blocking("discard")) then
        exec_cmd("coach dismiss")
      end
      local line = string.format("hand %d %s", uid, ak)
      local ok, msg, directive = exec_cmd(line)
      if not ok then
        send({ id = id, ok = false, error = tostring(msg or (line .. " refused")), state = build_observation(nil) })
        return
      end
      job = {
        id = id,
        kind = "settle",
        glide = directive and directive.glide or nil,
        capture = capture_state,
        min_frames = capture_state and capture_state.min_settle or 0,
        frames = 0,
        max_frames = 1200,
        pred = function() return quiet() end,
        result = { dispatched = true, command = line, message = msg and tostring(msg) or nil, settled = true },
      }
      return
    end

    if ak == "end_turn" then
      if G.STATE ~= "fight" then
        send({ id = id, ok = false, error = "cannot end_turn outside fight (state=" .. tostring(G.STATE) .. ")", state = build_observation(nil) })
        return
      end
      if not session.preserve_coach and G.COACH and G.COACH.blocking and G.COACH.blocking("end_turn") then
        exec_cmd("coach dismiss")
      end
      local prev_turn = (G.RUN and G.RUN.fight and G.RUN.fight.turn) or 0
      local ok, msg = exec_cmd("end_turn")
      if not ok then
        send({ id = id, ok = false, error = tostring(msg or "end_turn refused"), state = build_observation(nil) })
        return
      end
      job = {
        id = id,
        kind = "settle",
        capture = capture_state,
        min_frames = capture_state and capture_state.min_settle or 0,
        frames = 0,
        max_frames = 1800,
        pred = function()
          if G.STATE ~= "fight" then return quiet() end
          return G.RUN and G.RUN.fight and (G.RUN.fight.turn or 0) > prev_turn and quiet()
        end,
        result = { dispatched = true, command = "end_turn", message = msg and tostring(msg) or nil, settled = true },
      }
      return
    end

    if ak == "pick_node" then
      if G.STATE ~= "map" then
        send({ id = id, ok = false, error = "cannot pick_node outside map", state = build_observation(nil) })
        return
      end
      local node_id = tonumber(action.node_id)
      if not node_id then
        send({ id = id, ok = false, error = "pick_node requires numeric node_id", state = build_observation(nil) })
        return
      end
      local line = string.format("map click %d", node_id)
      local ok, msg = exec_cmd(line)
      if not ok then
        send({ id = id, ok = false, error = tostring(msg or (line .. " failed")), state = build_observation(nil) })
        return
      end
      job = {
        id = id,
        kind = "settle",
        capture = capture_state,
        min_frames = capture_state and capture_state.min_settle or 0,
        frames = 0,
        max_frames = 1800,
        pred = function()
          if G.STATE == "fight" then
            return G.RUN and G.RUN.fight and (G.RUN.fight.turn or 0) >= 1 and quiet()
          end
          return G.STATE ~= "map" and quiet()
        end,
        result = { dispatched = true, command = line, message = msg and tostring(msg) or nil, settled = true },
      }
      return
    end

    if ak == "cmd" then
      if type(action.line) ~= "string" or action.line == "" then
        send({ id = id, ok = false, error = "cmd requires non-empty string 'line'", state = build_observation(nil) })
        return
      end
      local ok, msg, directive = exec_cmd(action.line)
      if not ok then
        send({ id = id, ok = false, error = tostring(msg or "cmd failed"), state = build_observation(nil) })
        return
      end
      job = {
        id = id,
        kind = "settle",
        glide = directive and directive.glide or nil,
        capture = capture_state,
        min_frames = capture_state and capture_state.min_settle or 0,
        frames = 0,
        max_frames = 1200,
        pred = function() return quiet() end,
        result = { dispatched = true, command = action.line, message = msg and tostring(msg) or nil, settled = true },
      }
      return
    end

    -- Surface C: raw user-like pointer/keyboard inputs
    if ak == "click" then
      local x, y = tonumber(action.x), tonumber(action.y)
      if not x or not y then
        send({ id = id, ok = false, error = "click requires numeric x, y", state = build_observation(nil) })
        return
      end
      local btn = tonumber(action.button) or 1
      ctx.mousepressed(x, y, btn)
      job = {
        id = id,
        kind = "click_release",
        capture = capture_state,
        x = x,
        y = y,
        button = btn,
        hold = 2,
        frames = 0,
        max_frames = 1200,
      }
      return
    end

    if ak == "drag" then
      local x1, y1 = tonumber(action.x1), tonumber(action.y1)
      local x2, y2 = tonumber(action.x2), tonumber(action.y2)
      if not x1 or not y1 or not x2 or not y2 then
        send({ id = id, ok = false, error = "drag requires numeric x1, y1, x2, y2", state = build_observation(nil) })
        return
      end
      ctx.mousepressed(x1, y1, 1)
      job = {
        id = id,
        kind = "drag_move",
        capture = capture_state,
        x1 = x1, y1 = y1, x2 = x2, y2 = y2,
        prev_x = x1, prev_y = y1,
        step = 0,
        steps = 18,
        frames = 0,
        max_frames = 1200,
      }
      return
    end

    if ak == "key" then
      if type(action.key) ~= "string" or action.key == "" then
        send({ id = id, ok = false, error = "key requires non-empty string 'key'", state = build_observation(nil) })
        return
      end
      ctx.keypressed(action.key)
      job = {
        id = id,
        kind = "key_release",
        capture = capture_state,
        key = action.key,
        hold = 2,
        frames = 0,
        max_frames = 1200,
      }
      return
    end

    send({ id = id, ok = false, error = "unsupported action kind: " .. tostring(ak), state = build_observation(nil) })
    return
  end

  send({ id = id, ok = false, error = "unknown op: " .. tostring(op), state = build_observation(nil) })
end

-- ============ Per-frame job stepper ============

local function tick_job()
  if not job then return end

  if job.kind == "capturing" then
    return
  end

  if job.kind == "wait_frames" then
    job.remaining = job.remaining - 1
    if job.remaining <= 0 then
      finish_job(job, true, { result = job.result })
    end
    return
  end

  if job.kind == "start" then
    job.frames = job.frames + 1
    if job.stage == "wait_map" then
      if G.STATE == "map" and coach_pending_empty() and quiet() then
        if job.mode == "run" then
          finish_job(job, true, {})
          return
        end
        local line = string.format("map enter %d %s", job.row, job.fight_kind)
        local ok, msg = exec_cmd(line)
        if not ok then
          finish_job(job, false, string.format("%s failed: %s", line, tostring(msg)))
          return
        end
        job.stage = "wait_fight"
        job.frames = 0
        job.max_frames = 1800
      elseif job.frames >= job.max_frames then
        finish_job(job, false, "start_new never reached quiet map state (state=" .. tostring(G.STATE) .. ")")
      end
    elseif job.stage == "wait_fight" then
      if G.STATE == "fight" and G.RUN and G.RUN.fight and (G.RUN.fight.turn or 0) >= 1 and quiet() then
        finish_job(job, true, {})
      elseif job.frames >= job.max_frames then
        finish_job(job, false, "fight never dealt turn 1 and settled (state=" .. tostring(G.STATE) .. ")")
      end
    end
    return
  end

  if job.kind == "click_release" then
    job.hold = job.hold - 1
    if job.hold <= 0 then
      ctx.mousereleased(job.x, job.y, job.button)
      job = {
        id = job.id,
        kind = "settle",
        capture = job.capture,
        min_frames = job.capture and job.capture.min_settle or 0,
        frames = 0,
        max_frames = job.max_frames,
        pred = settled_for_input,
        result = { dispatched = true, settled = true, message = string.format("click(%d,%d)", job.x, job.y) },
      }
    end
    return
  end

  if job.kind == "drag_move" then
    job.step = job.step + 1
    local t = math.min(1, job.step / job.steps)
    local nx = job.x1 + (job.x2 - job.x1) * t
    local ny = job.y1 + (job.y2 - job.y1) * t
    ctx.mousemoved(nx, ny, nx - job.prev_x, ny - job.prev_y)
    job.prev_x, job.prev_y = nx, ny
    if job.step == job.steps - 1 and job.capture and job.capture.pre_release then
      snap_keyframe(job.capture, 0, "hover")
    end
    if job.step >= job.steps then
      ctx.mousereleased(job.x2, job.y2, 1)
      job = {
        id = job.id,
        kind = "settle",
        capture = job.capture,
        min_frames = job.capture and (job.capture.min_settle or 18) or 0,
        frames = 0,
        max_frames = job.max_frames,
        pred = settled_for_input,
        result = { dispatched = true, settled = true, message = string.format("drag(%d,%d->%d,%d)", job.x1, job.y1, job.x2, job.y2) },
      }
    end
    return
  end

  if job.kind == "key_release" then
    job.hold = job.hold - 1
    if job.hold <= 0 then
      ctx.keyreleased(job.key)
      job = {
        id = job.id,
        kind = "settle",
        capture = job.capture,
        min_frames = job.capture and job.capture.min_settle or 0,
        frames = 0,
        max_frames = job.max_frames,
        pred = settled_for_input,
        result = { dispatched = true, settled = true, message = "key(" .. job.key .. ")" },
      }
    end
    return
  end

  if job.kind == "wait_captures" then
    job.wait_frames = (job.wait_frames or 0) + 1
    if not job.capture or job.capture.pending <= 0 or job.wait_frames >= 120 then
      finish_job(job, true, { result = job.result })
    end
    return
  end

  if job.kind == "settle" then
    if job.glide then
      local g = job.glide
      if not G.dragging then
        job.glide = nil
        return
      end
      G.CURSOR.current.x = G.CURSOR.current.x + (g.x - G.CURSOR.current.x) * 0.2
      G.CURSOR.current.y = G.CURSOR.current.y + (g.y - G.CURSOR.current.y) * 0.2
      g.frames = g.frames - 1
      if g.frames <= 0 then
        job.glide = nil
        if g.release then
          ctx.execute("release")
        end
      end
      return
    end
    job.frames = job.frames + 1
    if job.capture and job.capture.offsets[job.frames] then
      snap_keyframe(job.capture, job.frames, string.format("f%d", job.frames))
    end
    local min_f = job.min_frames or 0
    local done_settle = (job.frames >= min_f and job.pred(job.frames))
    local timed_out = job.frames >= job.max_frames
    if done_settle or timed_out then
      local res = job.result or { dispatched = true }
      if timed_out and not done_settle then
        res.settled = false
      end
      if job.capture and job.capture.pending > 0 then
        job = {
          id = job.id,
          kind = "wait_captures",
          capture = job.capture,
          result = res,
          wait_frames = 0,
        }
      else
        finish_job(job, true, { result = res })
      end
    end
  end
end

-- ============ Module lifecycle (called by game/main.lua) ============

function M.init(bridge_ctx)
  ctx = bridge_ctx
  local port = tonumber(os.getenv("SPYGAME_BRIDGE_PORT"))
  if not port then
    print("[love_bridge] SPYGAME_BRIDGE_PORT not set; bridge idle")
    return
  end
  local client, err = socket.tcp()
  if not client then
    print("[love_bridge] socket.tcp failed: " .. tostring(err))
    return
  end
  client:settimeout(5)
  local ok, conn_err = client:connect("127.0.0.1", port)
  if not ok then
    print("[love_bridge] connect 127.0.0.1:" .. tostring(port) .. " failed: " .. tostring(conn_err))
    client:close()
    return
  end
  client:settimeout(0)
  sock = client
  active_flag = true
  print("[love_bridge] connected to 127.0.0.1:" .. tostring(port))
end

function M.active()
  return active_flag
end

function M.tick(_dt)
  if not sock then return end

  -- Advance any in-flight job first.
  if job then
    tick_job()
    return
  end

  -- Non-blocking poll for the next JSONL request line.
  local chunk, err, partial = sock:receive("*l")
  local line = chunk
  if not line and partial and #partial > 0 then
    recv_buf = recv_buf .. partial
  end
  if err == "closed" then
    sock:close()
    sock = nil
    active_flag = false
    ctx.quit()
    return
  end
  if line then
    if #recv_buf > 0 then
      line = recv_buf .. line
      recv_buf = ""
    end
    if line:match("%S") then
      local ok_dec, req = pcall(json.decode, line)
      if not ok_dec or type(req) ~= "table" then
        send({ id = -1, ok = false, error = "invalid request JSON: " .. tostring(req) })
      else
        local ok_run, run_err = pcall(start_request, req)
        if not ok_run then
          send({ id = tonumber(req.id) or 0, ok = false, error = tostring(run_err), state = build_observation(nil) })
        end
      end
    end
  end
end

function M.shutdown()
  restore_intro_stage()
  if sock then
    pcall(function() sock:close() end)
    sock = nil
  end
  active_flag = false
end

return M
