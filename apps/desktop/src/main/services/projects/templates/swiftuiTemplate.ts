import { createHash } from "node:crypto";
import type { ProjectTemplateFile, ProjectTemplateNames } from "./types";
import { markdownHeading, pbxprojString, swiftStringLiteral, xmlEscape } from "./projectTemplateNames";
import { placeholderIconPng } from "./placeholderIcon";

/**
 * A SwiftUI iPhone/iPad app as Xcode 16+ makes it: a ready `.xcodeproj` (no
 * XcodeGen or other setup step) whose app folder is a synchronized group
 * (`objectVersion = 77`), so a Swift file an agent adds to the folder is part
 * of the build without editing the project file. A shared scheme lets
 * `xcodebuild -scheme` and cloud builders find the target before Xcode ever
 * opens the project. Info.plist is generated from build settings.
 */
export const SWIFTUI_TEMPLATE_DEPLOYMENT_TARGET = "17.0";

/** A stable 24-hex-digit pbxproj object ID: the same project name always yields the same file. */
function objectIds(seed: string) {
  const id = (key: string) => createHash("sha256").update(`${seed}\0${key}`).digest("hex").slice(0, 24).toUpperCase();
  return {
    project: id("project"),
    mainGroup: id("mainGroup"),
    productsGroup: id("productsGroup"),
    appFolder: id("appFolder"),
    productRef: id("productRef"),
    target: id("target"),
    sources: id("sources"),
    frameworks: id("frameworks"),
    resources: id("resources"),
    projectConfigs: id("projectConfigs"),
    projectDebug: id("projectDebug"),
    projectRelease: id("projectRelease"),
    targetConfigs: id("targetConfigs"),
    targetDebug: id("targetDebug"),
    targetRelease: id("targetRelease"),
    testsFolder: id("testsFolder"),
    testsProductRef: id("testsProductRef"),
    testsTarget: id("testsTarget"),
    testsSources: id("testsSources"),
    testsFrameworks: id("testsFrameworks"),
    testsResources: id("testsResources"),
    testsConfigs: id("testsConfigs"),
    testsDebug: id("testsDebug"),
    testsRelease: id("testsRelease"),
    testsDependency: id("testsDependency"),
    testsProxy: id("testsProxy"),
  };
}

const SHARED_PROJECT_SETTINGS = `				ALWAYS_SEARCH_USER_PATHS = NO;
				ASSETCATALOG_COMPILER_GENERATE_SWIFT_ASSET_SYMBOL_EXTENSIONS = YES;
				CLANG_ANALYZER_NONNULL = YES;
				CLANG_CXX_LANGUAGE_STANDARD = "gnu++20";
				CLANG_ENABLE_MODULES = YES;
				CLANG_ENABLE_OBJC_ARC = YES;
				CLANG_ENABLE_OBJC_WEAK = YES;
				CLANG_WARN_DOCUMENTATION_COMMENTS = YES;
				CLANG_WARN_UNGUARDED_AVAILABILITY = YES_AGGRESSIVE;
				COPY_PHASE_STRIP = NO;
				ENABLE_STRICT_OBJC_MSGSEND = YES;
				ENABLE_USER_SCRIPT_SANDBOXING = YES;
				GCC_C_LANGUAGE_STANDARD = gnu17;
				GCC_NO_COMMON_BLOCKS = YES;
				IPHONEOS_DEPLOYMENT_TARGET = ${SWIFTUI_TEMPLATE_DEPLOYMENT_TARGET};
				LOCALIZATION_PREFERS_STRING_CATALOGS = YES;
				MTL_FAST_MATH = YES;
				SDKROOT = iphoneos;`;

function targetSettings(names: ProjectTemplateNames): string {
  return `				ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
				ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME = AccentColor;
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1;
				ENABLE_PREVIEWS = YES;
				GENERATE_INFOPLIST_FILE = YES;
				INFOPLIST_KEY_CFBundleDisplayName = ${pbxprojString(names.displayName)};
				INFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO;
				INFOPLIST_KEY_UIApplicationSceneManifest_Generation = YES;
				INFOPLIST_KEY_UIApplicationSupportsIndirectInputEvents = YES;
				INFOPLIST_KEY_UILaunchScreen_Generation = YES;
				INFOPLIST_KEY_UISupportedInterfaceOrientations_iPad = "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
				INFOPLIST_KEY_UISupportedInterfaceOrientations_iPhone = "UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
				LD_RUNPATH_SEARCH_PATHS = (
					"$(inherited)",
					"@executable_path/Frameworks",
				);
				MARKETING_VERSION = 1.0;
				PRODUCT_BUNDLE_IDENTIFIER = ${pbxprojString(names.bundleIdentifier)};
				PRODUCT_NAME = "$(TARGET_NAME)";
				SWIFT_EMIT_LOC_STRINGS = YES;
				SWIFT_VERSION = 5.0;
				TARGETED_DEVICE_FAMILY = "1,2";`;
}

/** The unit test bundle: hosted in the app so `@testable import` reaches its types. */
function testTargetSettings(names: ProjectTemplateNames): string {
  const name = names.swiftModuleName;
  return `				BUNDLE_LOADER = "$(TEST_HOST)";
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1;
				GENERATE_INFOPLIST_FILE = YES;
				MARKETING_VERSION = 1.0;
				PRODUCT_BUNDLE_IDENTIFIER = ${pbxprojString(`${names.bundleIdentifier}Tests`)};
				PRODUCT_NAME = "$(TARGET_NAME)";
				SWIFT_EMIT_LOC_STRINGS = NO;
				SWIFT_VERSION = 5.0;
				TARGETED_DEVICE_FAMILY = "1,2";
				TEST_HOST = "$(BUILT_PRODUCTS_DIR)/${name}.app/$(BUNDLE_EXECUTABLE_FOLDER_PATH)/${name}";`;
}

function pbxproj(names: ProjectTemplateNames): string {
  const name = names.swiftModuleName;
  const ids = objectIds(name);
  return `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 77;
	objects = {

/* Begin PBXContainerItemProxy section */
		${ids.testsProxy} /* PBXContainerItemProxy */ = {
			isa = PBXContainerItemProxy;
			containerPortal = ${ids.project} /* Project object */;
			proxyType = 1;
			remoteGlobalIDString = ${ids.target};
			remoteInfo = ${name};
		};
/* End PBXContainerItemProxy section */

/* Begin PBXFileReference section */
		${ids.productRef} /* ${name}.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = ${name}.app; sourceTree = BUILT_PRODUCTS_DIR; };
		${ids.testsProductRef} /* ${name}Tests.xctest */ = {isa = PBXFileReference; explicitFileType = wrapper.cfbundle; includeInIndex = 0; path = ${name}Tests.xctest; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXFileSystemSynchronizedRootGroup section */
		${ids.appFolder} /* ${name} */ = {
			isa = PBXFileSystemSynchronizedRootGroup;
			path = ${name};
			sourceTree = "<group>";
		};
		${ids.testsFolder} /* ${name}Tests */ = {
			isa = PBXFileSystemSynchronizedRootGroup;
			path = ${name}Tests;
			sourceTree = "<group>";
		};
/* End PBXFileSystemSynchronizedRootGroup section */

/* Begin PBXFrameworksBuildPhase section */
		${ids.frameworks} /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
		${ids.testsFrameworks} /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		${ids.mainGroup} = {
			isa = PBXGroup;
			children = (
				${ids.appFolder} /* ${name} */,
				${ids.testsFolder} /* ${name}Tests */,
				${ids.productsGroup} /* Products */,
			);
			sourceTree = "<group>";
		};
		${ids.productsGroup} /* Products */ = {
			isa = PBXGroup;
			children = (
				${ids.productRef} /* ${name}.app */,
				${ids.testsProductRef} /* ${name}Tests.xctest */,
			);
			name = Products;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		${ids.target} /* ${name} */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = ${ids.targetConfigs} /* Build configuration list for PBXNativeTarget "${name}" */;
			buildPhases = (
				${ids.sources} /* Sources */,
				${ids.frameworks} /* Frameworks */,
				${ids.resources} /* Resources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			fileSystemSynchronizedGroups = (
				${ids.appFolder} /* ${name} */,
			);
			name = ${name};
			packageProductDependencies = (
			);
			productName = ${name};
			productReference = ${ids.productRef} /* ${name}.app */;
			productType = "com.apple.product-type.application";
		};
		${ids.testsTarget} /* ${name}Tests */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = ${ids.testsConfigs} /* Build configuration list for PBXNativeTarget "${name}Tests" */;
			buildPhases = (
				${ids.testsSources} /* Sources */,
				${ids.testsFrameworks} /* Frameworks */,
				${ids.testsResources} /* Resources */,
			);
			buildRules = (
			);
			dependencies = (
				${ids.testsDependency} /* PBXTargetDependency */,
			);
			fileSystemSynchronizedGroups = (
				${ids.testsFolder} /* ${name}Tests */,
			);
			name = ${name}Tests;
			packageProductDependencies = (
			);
			productName = ${name}Tests;
			productReference = ${ids.testsProductRef} /* ${name}Tests.xctest */;
			productType = "com.apple.product-type.bundle.unit-test";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		${ids.project} /* Project object */ = {
			isa = PBXProject;
			attributes = {
				BuildIndependentTargetsInParallel = 1;
				LastSwiftUpdateCheck = 1600;
				LastUpgradeCheck = 1600;
				TargetAttributes = {
					${ids.target} = {
						CreatedOnToolsVersion = 16.0;
					};
					${ids.testsTarget} = {
						CreatedOnToolsVersion = 16.0;
						TestTargetID = ${ids.target};
					};
				};
			};
			buildConfigurationList = ${ids.projectConfigs} /* Build configuration list for PBXProject "${name}" */;
			developmentRegion = en;
			hasScannedForEncodings = 0;
			knownRegions = (
				en,
				Base,
			);
			mainGroup = ${ids.mainGroup};
			minimizedProjectReferenceProxies = 1;
			preferredProjectObjectVersion = 77;
			productRefGroup = ${ids.productsGroup} /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				${ids.target} /* ${name} */,
				${ids.testsTarget} /* ${name}Tests */,
			);
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		${ids.resources} /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
		${ids.testsResources} /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		${ids.sources} /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
		${ids.testsSources} /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin PBXTargetDependency section */
		${ids.testsDependency} /* PBXTargetDependency */ = {
			isa = PBXTargetDependency;
			target = ${ids.target} /* ${name} */;
			targetProxy = ${ids.testsProxy} /* PBXContainerItemProxy */;
		};
/* End PBXTargetDependency section */

/* Begin XCBuildConfiguration section */
		${ids.projectDebug} /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${SHARED_PROJECT_SETTINGS}
				DEBUG_INFORMATION_FORMAT = dwarf;
				ENABLE_TESTABILITY = YES;
				GCC_DYNAMIC_NO_PIC = NO;
				GCC_OPTIMIZATION_LEVEL = 0;
				GCC_PREPROCESSOR_DEFINITIONS = (
					"DEBUG=1",
					"$(inherited)",
				);
				MTL_ENABLE_DEBUG_INFO = INCLUDE_SOURCE;
				ONLY_ACTIVE_ARCH = YES;
				SWIFT_ACTIVE_COMPILATION_CONDITIONS = "DEBUG $(inherited)";
				SWIFT_OPTIMIZATION_LEVEL = "-Onone";
			};
			name = Debug;
		};
		${ids.projectRelease} /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${SHARED_PROJECT_SETTINGS}
				DEBUG_INFORMATION_FORMAT = "dwarf-with-dsym";
				ENABLE_NS_ASSERTIONS = NO;
				MTL_ENABLE_DEBUG_INFO = NO;
				SWIFT_COMPILATION_MODE = wholemodule;
				VALIDATE_PRODUCT = YES;
			};
			name = Release;
		};
		${ids.targetDebug} /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${targetSettings(names)}
			};
			name = Debug;
		};
		${ids.targetRelease} /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${targetSettings(names)}
			};
			name = Release;
		};
		${ids.testsDebug} /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${testTargetSettings(names)}
			};
			name = Debug;
		};
		${ids.testsRelease} /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
${testTargetSettings(names)}
			};
			name = Release;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		${ids.projectConfigs} /* Build configuration list for PBXProject "${name}" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				${ids.projectDebug} /* Debug */,
				${ids.projectRelease} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
		${ids.targetConfigs} /* Build configuration list for PBXNativeTarget "${name}" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				${ids.targetDebug} /* Debug */,
				${ids.targetRelease} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
		${ids.testsConfigs} /* Build configuration list for PBXNativeTarget "${name}Tests" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				${ids.testsDebug} /* Debug */,
				${ids.testsRelease} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
/* End XCConfigurationList section */
	};
	rootObject = ${ids.project} /* Project object */;
}
`;
}

function scheme(names: ProjectTemplateNames): string {
  const name = xmlEscape(names.swiftModuleName);
  const reference = `<BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "${objectIds(names.swiftModuleName).target}"
               BuildableName = "${name}.app"
               BlueprintName = "${name}"
               ReferencedContainer = "container:${name}.xcodeproj">
            </BuildableReference>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1600"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            ${reference}
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES">
      <Testables>
         <TestableReference
            skipped = "NO"
            parallelizable = "YES">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "${objectIds(names.swiftModuleName).testsTarget}"
               BuildableName = "${name}Tests.xctest"
               BlueprintName = "${name}Tests"
               ReferencedContainer = "container:${name}.xcodeproj">
            </BuildableReference>
         </TestableReference>
      </Testables>
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         ${reference}
      </BuildableProductRunnable>
   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         ${reference}
      </BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
`;
}

const WORKSPACE_DATA = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace
   version = "1.0">
   <FileRef
      location = "self:">
   </FileRef>
</Workspace>
`;

const ASSET_CATALOG_INFO = `{
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
`;

const ACCENT_COLOR = `{
  "colors" : [
    {
      "idiom" : "universal"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
`;

const APP_ICON = `{
  "images" : [
    {
      "filename" : "AppIcon.png",
      "idiom" : "universal",
      "platform" : "ios",
      "size" : "1024x1024"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
`;

const GITIGNORE = `# Xcode
build/
DerivedData/
xcuserdata/
*.xcuserstate
*.xcscmblueprint
*.moved-aside

# Swift Package Manager
.build/
.swiftpm/

# Signing material
*.p8
*.p12
*.mobileprovision

# DAEX
.daex/
.ade/

# macOS
.DS_Store
`;

export function swiftuiTemplateFiles(names: ProjectTemplateNames): ProjectTemplateFile[] {
  const name = names.swiftModuleName;
  const project = `${name}.xcodeproj`;
  const assets = `${name}/Assets.xcassets`;
  return [
    { path: `${project}/project.pbxproj`, contents: pbxproj(names) },
    { path: `${project}/project.xcworkspace/contents.xcworkspacedata`, contents: WORKSPACE_DATA },
    { path: `${project}/xcshareddata/xcschemes/${name}.xcscheme`, contents: scheme(names) },
    {
      path: `${name}/${name}App.swift`,
      contents: `import SwiftUI

@main
struct ${name}App: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
`,
    },
    {
      path: `${name}/ContentView.swift`,
      contents: `import SwiftUI

struct ContentView: View {
    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "swift")
                .imageScale(.large)
                .foregroundStyle(.tint)
            Text(${swiftStringLiteral(names.displayName)})
                .font(.title2.bold())
            Text("Edit ContentView.swift to get started.")
                .foregroundStyle(.secondary)
        }
        .padding()
    }
}

#Preview {
    ContentView()
}
`,
    },
    { path: `${assets}/Contents.json`, contents: ASSET_CATALOG_INFO },
    { path: `${assets}/AccentColor.colorset/Contents.json`, contents: ACCENT_COLOR },
    { path: `${assets}/AppIcon.appiconset/Contents.json`, contents: APP_ICON },
    // A plain placeholder so the release check's icon row passes from the start.
    { path: `${assets}/AppIcon.appiconset/AppIcon.png`, contents: placeholderIconPng() },
    {
      path: `${name}Tests/${name}Tests.swift`,
      contents: `import XCTest
@testable import ${name}

/// A first test so \`daex apple test\` has something to run. Add yours here.
final class ${name}Tests: XCTestCase {
    func testContentViewBuilds() {
        _ = ContentView()
    }
}
`,
    },
    { path: ".gitignore", contents: GITIGNORE },
    {
      path: "README.md",
      contents: `# ${markdownHeading(names.displayName)}\n\nA SwiftUI app for iPhone and iPad (iOS ${SWIFTUI_TEMPLATE_DEPLOYMENT_TARGET}+). Open \`${project}\` in Xcode 16 or later, or build from a terminal:\n\n\`\`\`sh\nxcodebuild -project ${project} -scheme ${name} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' build\n\`\`\`\n\nNew Swift files in \`${name}/\` are part of the app automatically.\n`,
    },
  ];
}
