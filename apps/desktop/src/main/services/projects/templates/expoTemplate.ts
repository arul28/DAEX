import { placeholderIconPng } from "./placeholderIcon";
import type { ProjectTemplateFile, ProjectTemplateNames } from "./types";
import { markdownHeading } from "./projectTemplateNames";

/**
 * Expo SDK 58 "blank (TypeScript)": the files `create-expo-app --template
 * blank-typescript` writes for SDK 58 (`expo-template-blank-typescript@58`),
 * minus the image assets, so it runs in Expo Go with no download besides
 * `npm install`. Versions follow `api.expo.dev/v2/versions/latest` for SDK 58;
 * bump them together when the starter moves to a new SDK.
 */
export const EXPO_TEMPLATE_SDK_MAJOR = 58;

const EXPO_DEPENDENCIES = {
  expo: "~58.1.2",
  "expo-status-bar": "~58.0.6",
  react: "19.3.0",
  "react-native": "0.88.2",
} as const;

/** The test tools too (`jest`, `@types/jest` from SDK 58's related packages; `jest-expo` follows the SDK), so `npm test` runs. */
const EXPO_DEV_DEPENDENCIES = {
  "@types/jest": "30.0.0",
  "@types/react": "~19.3.0",
  jest: "~30.5.2",
  "jest-expo": "~58.0.16",
  // React's own test renderer for 19 (the one jest-expo uses), so the starter test survives hooks.
  "test-renderer": "~1.3.0",
  typescript: "~6.0.3",
} as const;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const GITIGNORE = `# dependencies
node_modules/

# Expo
.expo/
dist/
web-build/
expo-env.d.ts

# Native folders made by \`expo prebuild\` (Continuous Native Generation)
/ios
/android
.kotlin/
*.orig.*

# Signing material
*.jks
*.p8
*.p12
*.key
*.mobileprovision
*.pem

# Metro
.metro-health-check*

# debug
npm-debug.*
yarn-debug.*
yarn-error.*

# DAEX
.daex/
.ade/

# macOS
.DS_Store

# local env files
.env
.env*.local

# typescript
*.tsbuildinfo
`;

const INDEX_TS = `import { registerRootComponent } from 'expo';

import App from './App';

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
`;

/**
 * One test, so a new app's `npm test` has something to run (`daex apple plan
 * test` points an Expo app with Jest at it). It really renders App, so it
 * keeps working once the app adds hooks.
 */
const APP_TEST_TSX = `import { act } from 'react';
import { createRoot } from 'test-renderer';

import App from './App';

test('the home screen renders', async () => {
  const root = createRoot();
  await act(async () => {
    root.render(<App />);
  });
  expect(JSON.stringify(root.container.toJSON())).toContain('Open up App.tsx');
});
`;

const APP_TSX = `import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';

export default function App() {
  return (
    <View style={styles.container}>
      <Text>Open up App.tsx to start working on your app!</Text>
      <StatusBar style="auto" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
`;

export function expoTemplateFiles(names: ProjectTemplateNames): ProjectTemplateFile[] {
  return [
    {
      path: "package.json",
      contents: json({
        name: names.slug,
        version: "1.0.0",
        private: true,
        main: "index.ts",
        scripts: {
          start: "expo start",
          android: "expo start --android",
          ios: "expo start --ios",
          web: "expo start --web",
          test: "jest",
        },
        jest: { preset: "jest-expo" },
        dependencies: EXPO_DEPENDENCIES,
        devDependencies: EXPO_DEV_DEPENDENCIES,
      }),
    },
    {
      path: "app.json",
      contents: json({
        expo: {
          name: names.displayName,
          slug: names.slug,
          version: "1.0.0",
          orientation: "portrait",
          userInterfaceStyle: "light",
          // A placeholder icon and the encryption answer, so a new app passes
          // the release check before anyone designs an icon.
          icon: "./assets/icon.png",
          ios: {
            supportsTablet: true,
            bundleIdentifier: names.bundleIdentifier,
            infoPlist: { ITSAppUsesNonExemptEncryption: false },
          },
        },
      }),
    },
    { path: "assets/icon.png", contents: placeholderIconPng() },
    { path: "tsconfig.json", contents: json({ extends: "expo/tsconfig.base", compilerOptions: { strict: true } }) },
    { path: "index.ts", contents: INDEX_TS },
    { path: "App.tsx", contents: APP_TSX },
    { path: "App.test.tsx", contents: APP_TEST_TSX, onlyWith: "package.json" },
    { path: ".gitignore", contents: GITIGNORE },
    {
      path: "README.md",
      contents: `# ${markdownHeading(names.displayName)}\n\nAn Expo SDK ${EXPO_TEMPLATE_SDK_MAJOR} app (TypeScript).\n\n\`\`\`sh\nnpm install\nnpx expo start\n\`\`\`\n\nOpen it in Expo Go on an iPhone or the iOS Simulator. Edit \`App.tsx\`; changes appear as you save.\n`,
    },
  ];
}
