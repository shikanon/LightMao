extends SceneTree

var output := ""
var observations: Array[Dictionary] = []

func _initialize() -> void:
	call_deferred("_probe")

func _probe() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1:
		quit(2)
		return
	output = args[0]
	root.size = Vector2i(960, 540)
	var main_path := str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if main_path.is_empty() or change_scene_to_file(main_path) != OK:
		quit(3)
		return
	await create_timer(2.0).timeout
	await _capture("01-menu")
	var play := _find_play(root)
	if play != null:
		var center := play.get_global_rect().get_center()
		_click(center, true)
		await create_timer(0.12).timeout
		_click(center, false)
		await create_timer(3.0).timeout
		await _capture("02-after-play")
	_key(KEY_W, true)
	await create_timer(1.2).timeout
	_key(KEY_W, false)
	await create_timer(0.5).timeout
	await _capture("03-after-forward")
	_key(KEY_E, true)
	await create_timer(0.15).timeout
	_key(KEY_E, false)
	await create_timer(1.2).timeout
	await _capture("04-after-interact")
	var file := FileAccess.open(output.path_join("observations.json"), FileAccess.WRITE)
	if file == null:
		quit(4)
		return
	file.store_string(JSON.stringify(observations, "  "))
	file.close()
	quit()

func _find_play(node: Node) -> Button:
	if node is Button and node.is_visible_in_tree() and node.text.strip_edges().to_lower() == "play":
		return node
	for child in node.get_children():
		var found := _find_play(child)
		if found != null:
			return found
	return null

func _click(at: Vector2, down: bool) -> void:
	var event := InputEventMouseButton.new()
	event.position = at
	event.global_position = at
	event.button_index = MOUSE_BUTTON_LEFT
	event.pressed = down
	root.push_input(event, true)

func _key(code: Key, down: bool) -> void:
	var event := InputEventKey.new()
	event.keycode = code
	event.physical_keycode = code
	event.pressed = down
	Input.parse_input_event(event)

func _players(node: Node, result: Array) -> void:
	if node is CharacterBody3D and node.get_script() != null and node.get_script().resource_path.ends_with("/player.gd"):
		result.append({"path": str(node.get_path()), "position": [node.global_position.x, node.global_position.y, node.global_position.z]})
	for child in node.get_children():
		_players(child, result)

func _capture(label: String) -> void:
	await RenderingServer.frame_post_draw
	var image := root.get_texture().get_image()
	var error := image.save_png(output.path_join("frame-" + label + ".png")) if image != null else ERR_UNAVAILABLE
	var players: Array = []
	_players(root, players)
	observations.append({"step": label, "scene": str(current_scene.scene_file_path) if current_scene else "",
		"players": players, "screenshotSaved": error == OK})
