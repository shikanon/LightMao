/** Included verbatim in each prepared bundle. No model text becomes code. */
export const godotAnimationSource = String.raw`extends Node
# LightMao Godot animation v2. Keep this helper in the character's shared root.
# Import the PNGs first. load_animation returns false without replacing a prior animation on failure.
# Legacy two-argument calls autoplay: video effects once, sprite sheets loop.
# For gameplay time: load_animation(sprite, path, false), then update_animation each frame
# with milliseconds since the real event. duration_ms=0 uses the manifest duration.
const TIMING_META := &"lightmao_animation_timing_v2"

func load_animation(sprite: AnimatedSprite2D, manifest_path: String, autoplay: bool = true, loop_override: Variant = null) -> bool:
	if not is_instance_valid(sprite) or not FileAccess.file_exists(manifest_path):
		push_error("LightMao animation: missing sprite or manifest")
		return false
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(manifest_path))
	if not parsed is Dictionary:
		push_error("LightMao animation: invalid manifest")
		return false
	var data: Dictionary = parsed
	var config: Variant = data.get("config", {})
	var entries: Variant = data.get("frames")
	var size: Variant = data.get("frameSize")
	var pivot: Variant = data.get("pivot")
	var fps: Variant = data.get("fps")
	if not config is Dictionary or config.get("usage") == "tiles" or data.get("kind") == "icon_sheet":
		push_error("LightMao animation: static tiles are not an animation")
		return false
	if not entries is Array or entries.is_empty() or entries.size() > 128 or not size is Dictionary or not pivot is Dictionary or not _positive_number(fps):
		push_error("LightMao animation: invalid frames, dimensions or FPS")
		return false
	var pixels: Variant = pivot.get("pixels")
	if not _positive_number(size.get("width")) or not _positive_number(size.get("height")) or float(fps) > 30.0 or not pixels is Dictionary:
		push_error("LightMao animation: invalid dimensions or pivot")
		return false
	var width := float(size.width)
	var height := float(size.height)
	if width > 2048.0 or height > 2048.0 or width != floor(width) or height != floor(height) or not _number(pixels.get("x")) or not _number(pixels.get("y")):
		push_error("LightMao animation: invalid frame dimensions or pivot")
		return false
	var pivot_x := float(pixels.x)
	var pivot_y := float(pixels.y)
	if pivot_x < 0.0 or pivot_x > width or pivot_y < 0.0 or pivot_y > height or (loop_override != null and not loop_override is bool):
		push_error("LightMao animation: invalid pivot or loop override")
		return false
	var frames := SpriteFrames.new()
	frames.set_animation_speed("default", float(fps))
	frames.set_animation_loop("default", data.get("kind") != "ultimate_video" if loop_override == null else bool(loop_override))
	var ends: Array[float] = []
	var duration := 0.0
	for index in range(entries.size()):
		var frame: Variant = entries[index]
		if not frame is Dictionary or frame.get("index") != index or not frame.get("file") is String:
			push_error("LightMao animation: invalid ordered frame")
			return false
		var file := str(frame.file)
		if file != file.get_file() or not file.ends_with(".png"):
			push_error("LightMao animation: frame must be a local PNG")
			return false
		var texture: Resource = load(manifest_path.get_base_dir().path_join(file))
		if not texture is Texture2D or texture.get_width() != int(width) or texture.get_height() != int(height):
			push_error("LightMao animation: missing texture or changed dimensions")
			return false
		var frame_pivot: Variant = frame.get("pivot", pixels)
		var frame_ms: Variant = frame.get("durationMs", 1000.0 / float(fps))
		if not frame_pivot is Dictionary or frame_pivot.get("x") != pivot_x or frame_pivot.get("y") != pivot_y or not _positive_number(frame_ms):
			push_error("LightMao animation: inconsistent pivot or invalid frame duration")
			return false
		duration += float(frame_ms)
		ends.append(duration)
		frames.add_frame("default", texture, float(frame_ms) * float(fps) / 1000.0)
	# Commit only after every resource and frame has loaded successfully.
	sprite.stop()
	sprite.sprite_frames = frames
	sprite.centered = true
	sprite.offset = Vector2(width / 2.0 - pivot_x, height / 2.0 - pivot_y)
	sprite.set_meta(TIMING_META, {"ends":ends,"duration_ms":duration})
	var finished := _finish_one_shot.bind(sprite)
	if not sprite.animation_finished.is_connected(finished):
		sprite.animation_finished.connect(finished)
	sprite.set_frame_and_progress(0, 0.0)
	sprite.visible = autoplay
	if autoplay:
		sprite.play("default")
	return true

func animation_duration_ms(sprite: AnimatedSprite2D) -> float:
	if not is_instance_valid(sprite) or not sprite.has_meta(TIMING_META):
		return 0.0
	return float(sprite.get_meta(TIMING_META).duration_ms)

func update_animation(sprite: AnimatedSprite2D, elapsed_ms: float, duration_ms: float = 0.0, loop: bool = false) -> int:
	if not is_instance_valid(sprite) or not sprite.has_meta(TIMING_META):
		push_error("LightMao animation: load successfully before updating")
		return -1
	if not _number(elapsed_ms) or elapsed_ms < 0.0 or not _number(duration_ms) or duration_ms < 0.0:
		push_error("LightMao animation: invalid elapsed time or duration")
		return -1
	var timing: Dictionary = sprite.get_meta(TIMING_META)
	var source_ms := float(timing.duration_ms)
	var event_ms := source_ms if duration_ms == 0.0 else duration_ms
	sprite.pause() # Never advance both the native playback clock and the event clock.
	if not loop and elapsed_ms >= event_ms:
		sprite.visible = false
		return -1
	var phase := fmod(elapsed_ms, event_ms) if loop else elapsed_ms
	phase = phase / event_ms * source_ms
	var ends: Array = timing.ends
	var first := 0
	var last := ends.size() - 1
	while first < last:
		var middle := int((first + last) / 2)
		if phase < float(ends[middle]):
			last = middle
		else:
			first = middle + 1
	sprite.animation = &"default"
	sprite.set_frame_and_progress(first, 0.0)
	sprite.visible = true
	return first

func _finish_one_shot(sprite: AnimatedSprite2D) -> void:
	if is_instance_valid(sprite) and not sprite.sprite_frames.get_animation_loop(sprite.animation):
		sprite.visible = false

func _number(value: Variant) -> bool:
	return (value is int or value is float) and not is_nan(float(value)) and not is_inf(float(value))

func _positive_number(value: Variant) -> bool:
	return _number(value) and float(value) > 0.0
`;
