import { Config } from "@remotion/cli/config";

Config.setVideoImageFormat("jpeg");
Config.setOverwriteOutput(true);

// Hardware acceleration is available on this machine (RTX 5070 Ti).
// Remotion bundles its own FFmpeg, so no system FFmpeg is required.
Config.setChromiumOpenGlRenderer("angle");
