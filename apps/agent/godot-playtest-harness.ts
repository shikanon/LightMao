import { godotPlaytestMaxCommands, godotPlaytestWaitFrames } from './godot-playtest-protocol.ts';

/** Parsed by Godot's ConfigFile in the isolated copy, preserving unrelated
 * project settings. MovieWriter chooses its size before the gameplay loop. */
export function godotMovieSetupHarness(viewport: { width: number; height: number }) {
  return `extends SceneTree
func _initialize():
\tif ProjectSettings.get_setting("application/config/disable_project_settings_override", false):
\t\tpush_error("Native movie requires enabled scoped project setting overrides")
\t\tquit(1)
\t\treturn
\tvar target = str(ProjectSettings.get_setting("application/config/project_settings_override", ""))
\tif target.is_empty():
\t\ttarget = "res://override.cfg"
\tif not target.begins_with("res://") or ".." in target or "\\\\" in target:
\t\tpush_error("Native movie override must stay in the captured project")
\t\tquit(1)
\t\treturn
\tvar config = ConfigFile.new()
\tif FileAccess.file_exists(target) and config.load(target) != OK:
\t\tpush_error("Native movie cannot parse the existing override")
\t\tquit(1)
\t\treturn
\tconfig.set_value("display", "window/size/viewport_width", ${viewport.width})
\tconfig.set_value("display", "window/size/viewport_height", ${viewport.height})
\tconfig.set_value("display", "window/size/window_width_override", ${viewport.width})
\tconfig.set_value("display", "window/size/window_height_override", ${viewport.height})
\tif config.save(target) != OK:
\t\tpush_error("Native movie cannot save the scoped override")
\t\tquit(1)
\t\treturn
\tquit(0)
`;
}

// Fixed SceneTree driver in the authorized project copy. Commands are observed IDs or bounded waits.
export const godotPlaytestHarness = `extends SceneTree
var scene: Node
var step_number := 0
var input_count := 0
var wait_count := 0
var trace: Array = []
var allowed: Array = []
const MAX_COMMANDS = ${godotPlaytestMaxCommands}
const WAIT_FRAMES = ${godotPlaytestWaitFrames}
const KEYS = {"UP":KEY_UP,"DOWN":KEY_DOWN,"LEFT":KEY_LEFT,"RIGHT":KEY_RIGHT,"W":KEY_W,"A":KEY_A,"S":KEY_S,"D":KEY_D,"SPACE":KEY_SPACE,"ENTER":KEY_ENTER,"ESCAPE":KEY_ESCAPE,"R":KEY_R,"E":KEY_E,"SHIFT":KEY_SHIFT,"0":KEY_0,"1":KEY_1,"2":KEY_2,"3":KEY_3,"4":KEY_4,"5":KEY_5,"6":KEY_6,"7":KEY_7,"8":KEY_8,"9":KEY_9}

func _initialize() -> void:
\tcall_deferred("start_game")

func start_game() -> void:
\tvar path = ProjectSettings.get_setting("application/run/main_scene", "")
\tvar packed = load(path)
\tif not packed is PackedScene:
\t\tpush_error("Missing playable main scene")
\t\tquit(1)
\t\treturn
\tscene = packed.instantiate()
\troot.add_child(scene)
\tcurrent_scene = scene
\tawait process_frame
\tawait process_frame
\twhile step_number <= MAX_COMMANDS:
\t\tallowed = []
\t\tif scene.has_method("lightmao_actions"):
\t\t\tvar proposed = scene.call("lightmao_actions")
\t\t\tif proposed is Array:
\t\t\t\tfor item in proposed.slice(0, 24):
\t\t\t\t\tif item is Dictionary and item.has("id") and KEYS.has(str(item.get("key", ""))):
\t\t\t\t\t\tallowed.append({"id":str(item.id).substr(0,60),"label":str(item.get("label",item.id)).substr(0,300),"key":str(item.key),"frames":clampi(int(item.get("frames",12)),1,120)})
\t\tif step_number >= MAX_COMMANDS:
\t\t\tallowed = []
\t\tvar state: Dictionary = {}
\t\tif scene.has_method("lightmao_observe"):
\t\t\tvar reported = scene.call("lightmao_observe")
\t\t\tif reported is Dictionary:
\t\t\t\tstate = reported
\t\tstate["engine_scene"] = str(scene.name)
\t\tstate["driver_inputs"] = input_count
\t\tstate["driver_steps"] = step_number
\t\tstate["driver_waits"] = wait_count
\t\tvar observation = {"id":str(step_number),"state":state,"actions":allowed,"engineFrame":Engine.get_process_frames()}
\t\tif step_number < MAX_COMMANDS:
\t\t\tobservation["waitFrames"] = WAIT_FRAMES
\t\tvar encoded = JSON.stringify(observation)
\t\tif encoded.length() > 24000:
\t\t\tpush_error("Playtest observation exceeds limit")
\t\t\tquit(1)
\t\t\treturn
\t\ttrace.append(observation)
\t\tprint("LIGHTMAO_PLAYTEST_OBSERVATION:" + encoded)
\t\tvar command = JSON.parse_string(OS.read_string_from_stdin())
\t\tif not command is Dictionary or command.size() != 1:
\t\t\tquit(2)
\t\t\treturn
\t\tif command.get("quit", false) == true:
\t\t\tDirAccess.make_dir_recursive_absolute("res://lightmao_artifacts")
\t\t\tvar file = FileAccess.open("res://lightmao_artifacts/playtest-observations.json", FileAccess.WRITE)
\t\t\tfile.store_string(JSON.stringify(trace, "  "))
\t\t\tif DisplayServer.get_name() != "headless":
\t\t\t\tawait RenderingServer.frame_post_draw
\t\t\t\troot.get_texture().get_image().save_png("res://lightmao_artifacts/native-playtest.png")
\t\t\tquit(0)
\t\t\treturn
\t\tif step_number >= MAX_COMMANDS:
\t\t\tpush_error("Playtest command budget reached; only final quit is allowed")
\t\t\tquit(1)
\t\t\treturn
\t\tif command.has("waitFrames"):
\t\t\tif command.waitFrames != WAIT_FRAMES:
\t\t\t\tpush_error("Unsupported playtest wait")
\t\t\t\tquit(1)
\t\t\t\treturn
\t\t\tfor frame in range(WAIT_FRAMES):
\t\t\t\tawait process_frame
\t\t\twait_count += 1
\t\t\tstep_number += 1
\t\t\tcontinue
\t\tvar selected: Dictionary = {}
\t\tfor action in allowed:
\t\t\tif action.id == command.get("actionId", ""):
\t\t\t\tselected = action
\t\tif selected.is_empty():
\t\t\tpush_error("Unobserved playtest action")
\t\t\tquit(1)
\t\t\treturn
\t\tvar event = InputEventKey.new()
\t\tevent.keycode = KEYS[selected.key]
\t\tevent.physical_keycode = KEYS[selected.key]
\t\tevent.pressed = true
\t\tInput.parse_input_event(event)
\t\tfor frame in range(int(selected.frames)):
\t\t\tawait process_frame
\t\tevent.pressed = false
\t\tInput.parse_input_event(event)
\t\tawait process_frame
\t\tinput_count += 1
\t\tstep_number += 1
\tquit(1)
`;

/** New visible runs sample state after the current draw completes. Keep the
 * original driver byte-for-byte so historical input recipes remain readable. */
export const godotRenderedPlaytestHarness = godotPlaytestHarness
  .replace('\t\tallowed = []', '\t\tawait RenderingServer.frame_post_draw\n\t\tallowed = []')
  .replace('\t\tvar encoded = JSON.stringify(observation)',
    '\t\tobservation["renderedFrame"] = Engine.get_frames_drawn()\n\t\tvar encoded = JSON.stringify(observation)');
