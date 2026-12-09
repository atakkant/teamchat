/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import type { ExpoConfig } from "expo/config";

/**
 * App configuration. Everything that identifies a particular build of the app comes from
 * environment variables, so you can build your own copy without editing this file.
 * Put them in `.env` (see `.env.example`) for local builds, and add them as EAS environment
 * variables (`npx eas-cli env:create`) for builds on Expo's servers.
 *
 *   TEAMCHAT_SERVER_URL   Server the sign-in screen suggests. People can type another one. Optional.
 *   APP_ID                Android package / iOS bundle id, e.g. com.yourname.teamchat.
 *   EAS_PROJECT_ID        From `npx eas-cli init`. Needed for builds and push notifications.
 *   EXPO_OWNER            Expo account or team that owns the project. Optional.
 *   GOOGLE_SERVICES_JSON  Path to your Firebase google-services.json (Android push). Optional.
 */
const env = process.env;
// Expo reads .env by itself, but eas-cli doesn't, so load it here too. Real environment
// variables (and EAS environment variables on Expo's build servers) win over the file.
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}
const appId = env.APP_ID || "com.example.teamchat";
const googleServices = env.GOOGLE_SERVICES_JSON || (existsSync("./google-services.json") ? "./google-services.json" : undefined);

const config: ExpoConfig = {
  name: "TeamChat",
  slug: "teamchat",
  version: "1.0.0",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  scheme: "teamchat",
  ios: {
    supportsTablet: true,
    bundleIdentifier: appId,
    entitlements: { "com.apple.developer.usernotifications.time-sensitive": true },
  },
  android: {
    adaptiveIcon: {
      backgroundColor: "#E6F4FE",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: false,
    package: appId,
    ...(googleServices && { googleServicesFile: googleServices }),
  },
  web: { favicon: "./assets/favicon.png" },
  plugins: ["expo-router", "expo-secure-store", ["expo-notifications", { color: "#0f766e" }]],
  extra: {
    apiUrl: env.TEAMCHAT_SERVER_URL || "",
    ...(env.EAS_PROJECT_ID && { eas: { projectId: env.EAS_PROJECT_ID } }),
    router: { asyncRoutes: { web: true } },
  },
  ...(env.EXPO_OWNER && { owner: env.EXPO_OWNER }),
};

export default config;
