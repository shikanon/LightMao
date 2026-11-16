/**
 * Fixed macOS graphics capability for authorized visible native engine runs.
 * IOAccelerator, cvmsServ and MTLCompilerService are the GPU/OpenGL/Metal
 * compiler entries identified by Chromium's sandbox/policy/mac/gpu.sb.
 * No general IOKit, Mach, file-extension, preference, network or process
 * permissions are granted.
 *
 * Verified with Godot 4.7.2 on Apple Silicon: without the GPU/OpenGL entries the
 * existing WindowServer-only policy silently falls back to software rendering.
 * Omitting the Metal compiler selects a GPU but fails actual shader drawing.
 */
export const nativeGraphicsSandboxProfile = `
(allow mach-lookup
  (global-name "com.apple.windowserver.active")
  (global-name "com.apple.hiservices-xpcservice")
  (global-name "com.apple.cvmsServ")
  (xpc-service-name "com.apple.MTLCompilerService"))
(allow iokit-open (iokit-connection "IOAccelerator"))
`;
