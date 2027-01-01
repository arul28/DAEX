var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to2, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to2, key) && key !== except)
        __defProp(to2, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to2;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ../../node_modules/@opentelemetry/api/build/src/version.js
var require_version = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/version.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.VERSION = void 0;
    exports.VERSION = "1.9.1";
  }
});

// ../../node_modules/@opentelemetry/api/build/src/internal/semver.js
var require_semver = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/internal/semver.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.isCompatible = exports._makeCompatibilityCheck = void 0;
    var version_1 = require_version();
    var re2 = /^(\d+)\.(\d+)\.(\d+)(-(.+))?$/;
    function _makeCompatibilityCheck(ownVersion) {
      const acceptedVersions = /* @__PURE__ */ new Set([ownVersion]);
      const rejectedVersions = /* @__PURE__ */ new Set();
      const myVersionMatch = ownVersion.match(re2);
      if (!myVersionMatch) {
        return () => false;
      }
      const ownVersionParsed = {
        major: +myVersionMatch[1],
        minor: +myVersionMatch[2],
        patch: +myVersionMatch[3],
        prerelease: myVersionMatch[4]
      };
      if (ownVersionParsed.prerelease != null) {
        return /* @__PURE__ */ __name(function isExactmatch(globalVersion) {
          return globalVersion === ownVersion;
        }, "isExactmatch");
      }
      function _reject(v) {
        rejectedVersions.add(v);
        return false;
      }
      __name(_reject, "_reject");
      function _accept(v) {
        acceptedVersions.add(v);
        return true;
      }
      __name(_accept, "_accept");
      return /* @__PURE__ */ __name(function isCompatible(globalVersion) {
        if (acceptedVersions.has(globalVersion)) {
          return true;
        }
        if (rejectedVersions.has(globalVersion)) {
          return false;
        }
        const globalVersionMatch = globalVersion.match(re2);
        if (!globalVersionMatch) {
          return _reject(globalVersion);
        }
        const globalVersionParsed = {
          major: +globalVersionMatch[1],
          minor: +globalVersionMatch[2],
          patch: +globalVersionMatch[3],
          prerelease: globalVersionMatch[4]
        };
        if (globalVersionParsed.prerelease != null) {
          return _reject(globalVersion);
        }
        if (ownVersionParsed.major !== globalVersionParsed.major) {
          return _reject(globalVersion);
        }
        if (ownVersionParsed.major === 0) {
          if (ownVersionParsed.minor === globalVersionParsed.minor && ownVersionParsed.patch <= globalVersionParsed.patch) {
            return _accept(globalVersion);
          }
          return _reject(globalVersion);
        }
        if (ownVersionParsed.minor <= globalVersionParsed.minor) {
          return _accept(globalVersion);
        }
        return _reject(globalVersion);
      }, "isCompatible");
    }
    __name(_makeCompatibilityCheck, "_makeCompatibilityCheck");
    exports._makeCompatibilityCheck = _makeCompatibilityCheck;
    exports.isCompatible = _makeCompatibilityCheck(version_1.VERSION);
  }
});

// ../../node_modules/@opentelemetry/api/build/src/internal/global-utils.js
var require_global_utils = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/internal/global-utils.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.unregisterGlobal = exports.getGlobal = exports.registerGlobal = void 0;
    var version_1 = require_version();
    var semver_1 = require_semver();
    var major = version_1.VERSION.split(".")[0];
    var GLOBAL_OPENTELEMETRY_API_KEY = /* @__PURE__ */ Symbol.for(`opentelemetry.js.api.${major}`);
    var _global = typeof globalThis === "object" ? globalThis : typeof self === "object" ? self : typeof window === "object" ? window : typeof global === "object" ? global : {};
    function registerGlobal(type, instance, diag, allowOverride = false) {
      var _a;
      const api = _global[GLOBAL_OPENTELEMETRY_API_KEY] = (_a = _global[GLOBAL_OPENTELEMETRY_API_KEY]) !== null && _a !== void 0 ? _a : {
        version: version_1.VERSION
      };
      if (!allowOverride && api[type]) {
        const err = new Error(`@opentelemetry/api: Attempted duplicate registration of API: ${type}`);
        diag.error(err.stack || err.message);
        return false;
      }
      if (api.version !== version_1.VERSION) {
        const err = new Error(`@opentelemetry/api: Registration of version v${api.version} for ${type} does not match previously registered API v${version_1.VERSION}`);
        diag.error(err.stack || err.message);
        return false;
      }
      api[type] = instance;
      diag.debug(`@opentelemetry/api: Registered a global for ${type} v${version_1.VERSION}.`);
      return true;
    }
    __name(registerGlobal, "registerGlobal");
    exports.registerGlobal = registerGlobal;
    function getGlobal(type) {
      var _a, _b2;
      const globalVersion = (_a = _global[GLOBAL_OPENTELEMETRY_API_KEY]) === null || _a === void 0 ? void 0 : _a.version;
      if (!globalVersion || !(0, semver_1.isCompatible)(globalVersion)) {
        return;
      }
      return (_b2 = _global[GLOBAL_OPENTELEMETRY_API_KEY]) === null || _b2 === void 0 ? void 0 : _b2[type];
    }
    __name(getGlobal, "getGlobal");
    exports.getGlobal = getGlobal;
    function unregisterGlobal(type, diag) {
      diag.debug(`@opentelemetry/api: Unregistering a global for ${type} v${version_1.VERSION}.`);
      const api = _global[GLOBAL_OPENTELEMETRY_API_KEY];
      if (api) {
        delete api[type];
      }
    }
    __name(unregisterGlobal, "unregisterGlobal");
    exports.unregisterGlobal = unregisterGlobal;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/diag/ComponentLogger.js
var require_ComponentLogger = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/diag/ComponentLogger.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.DiagComponentLogger = void 0;
    var global_utils_1 = require_global_utils();
    var DiagComponentLogger = class {
      static {
        __name(this, "DiagComponentLogger");
      }
      constructor(props) {
        this._namespace = props.namespace || "DiagComponentLogger";
      }
      debug(...args) {
        return logProxy("debug", this._namespace, args);
      }
      error(...args) {
        return logProxy("error", this._namespace, args);
      }
      info(...args) {
        return logProxy("info", this._namespace, args);
      }
      warn(...args) {
        return logProxy("warn", this._namespace, args);
      }
      verbose(...args) {
        return logProxy("verbose", this._namespace, args);
      }
    };
    exports.DiagComponentLogger = DiagComponentLogger;
    function logProxy(funcName, namespace, args) {
      const logger2 = (0, global_utils_1.getGlobal)("diag");
      if (!logger2) {
        return;
      }
      return logger2[funcName](namespace, ...args);
    }
    __name(logProxy, "logProxy");
  }
});

// ../../node_modules/@opentelemetry/api/build/src/diag/types.js
var require_types = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/diag/types.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.DiagLogLevel = void 0;
    var DiagLogLevel;
    (function(DiagLogLevel2) {
      DiagLogLevel2[DiagLogLevel2["NONE"] = 0] = "NONE";
      DiagLogLevel2[DiagLogLevel2["ERROR"] = 30] = "ERROR";
      DiagLogLevel2[DiagLogLevel2["WARN"] = 50] = "WARN";
      DiagLogLevel2[DiagLogLevel2["INFO"] = 60] = "INFO";
      DiagLogLevel2[DiagLogLevel2["DEBUG"] = 70] = "DEBUG";
      DiagLogLevel2[DiagLogLevel2["VERBOSE"] = 80] = "VERBOSE";
      DiagLogLevel2[DiagLogLevel2["ALL"] = 9999] = "ALL";
    })(DiagLogLevel = exports.DiagLogLevel || (exports.DiagLogLevel = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/diag/internal/logLevelLogger.js
var require_logLevelLogger = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/diag/internal/logLevelLogger.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createLogLevelDiagLogger = void 0;
    var types_1 = require_types();
    function createLogLevelDiagLogger(maxLevel, logger2) {
      if (maxLevel < types_1.DiagLogLevel.NONE) {
        maxLevel = types_1.DiagLogLevel.NONE;
      } else if (maxLevel > types_1.DiagLogLevel.ALL) {
        maxLevel = types_1.DiagLogLevel.ALL;
      }
      logger2 = logger2 || {};
      function _filterFunc(funcName, theLevel) {
        const theFunc = logger2[funcName];
        if (typeof theFunc === "function" && maxLevel >= theLevel) {
          return theFunc.bind(logger2);
        }
        return function() {
        };
      }
      __name(_filterFunc, "_filterFunc");
      return {
        error: _filterFunc("error", types_1.DiagLogLevel.ERROR),
        warn: _filterFunc("warn", types_1.DiagLogLevel.WARN),
        info: _filterFunc("info", types_1.DiagLogLevel.INFO),
        debug: _filterFunc("debug", types_1.DiagLogLevel.DEBUG),
        verbose: _filterFunc("verbose", types_1.DiagLogLevel.VERBOSE)
      };
    }
    __name(createLogLevelDiagLogger, "createLogLevelDiagLogger");
    exports.createLogLevelDiagLogger = createLogLevelDiagLogger;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/api/diag.js
var require_diag = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/api/diag.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.DiagAPI = void 0;
    var ComponentLogger_1 = require_ComponentLogger();
    var logLevelLogger_1 = require_logLevelLogger();
    var types_1 = require_types();
    var global_utils_1 = require_global_utils();
    var API_NAME = "diag";
    var DiagAPI = class _DiagAPI {
      static {
        __name(this, "DiagAPI");
      }
      /** Get the singleton instance of the DiagAPI API */
      static instance() {
        if (!this._instance) {
          this._instance = new _DiagAPI();
        }
        return this._instance;
      }
      /**
       * Private internal constructor
       * @private
       */
      constructor() {
        function _logProxy(funcName) {
          return function(...args) {
            const logger2 = (0, global_utils_1.getGlobal)("diag");
            if (!logger2)
              return;
            return logger2[funcName](...args);
          };
        }
        __name(_logProxy, "_logProxy");
        const self2 = this;
        const setLogger = /* @__PURE__ */ __name((logger2, optionsOrLogLevel = { logLevel: types_1.DiagLogLevel.INFO }) => {
          var _a, _b2, _c2;
          if (logger2 === self2) {
            const err = new Error("Cannot use diag as the logger for itself. Please use a DiagLogger implementation like ConsoleDiagLogger or a custom implementation");
            self2.error((_a = err.stack) !== null && _a !== void 0 ? _a : err.message);
            return false;
          }
          if (typeof optionsOrLogLevel === "number") {
            optionsOrLogLevel = {
              logLevel: optionsOrLogLevel
            };
          }
          const oldLogger = (0, global_utils_1.getGlobal)("diag");
          const newLogger = (0, logLevelLogger_1.createLogLevelDiagLogger)((_b2 = optionsOrLogLevel.logLevel) !== null && _b2 !== void 0 ? _b2 : types_1.DiagLogLevel.INFO, logger2);
          if (oldLogger && !optionsOrLogLevel.suppressOverrideMessage) {
            const stack = (_c2 = new Error().stack) !== null && _c2 !== void 0 ? _c2 : "<failed to generate stacktrace>";
            oldLogger.warn(`Current logger will be overwritten from ${stack}`);
            newLogger.warn(`Current logger will overwrite one already registered from ${stack}`);
          }
          return (0, global_utils_1.registerGlobal)("diag", newLogger, self2, true);
        }, "setLogger");
        self2.setLogger = setLogger;
        self2.disable = () => {
          (0, global_utils_1.unregisterGlobal)(API_NAME, self2);
        };
        self2.createComponentLogger = (options) => {
          return new ComponentLogger_1.DiagComponentLogger(options);
        };
        self2.verbose = _logProxy("verbose");
        self2.debug = _logProxy("debug");
        self2.info = _logProxy("info");
        self2.warn = _logProxy("warn");
        self2.error = _logProxy("error");
      }
    };
    exports.DiagAPI = DiagAPI;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/baggage/internal/baggage-impl.js
var require_baggage_impl = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/baggage/internal/baggage-impl.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.BaggageImpl = void 0;
    var BaggageImpl = class _BaggageImpl {
      static {
        __name(this, "BaggageImpl");
      }
      constructor(entries) {
        this._entries = entries ? new Map(entries) : /* @__PURE__ */ new Map();
      }
      getEntry(key) {
        const entry = this._entries.get(key);
        if (!entry) {
          return void 0;
        }
        return Object.assign({}, entry);
      }
      getAllEntries() {
        return Array.from(this._entries.entries());
      }
      setEntry(key, entry) {
        const newBaggage = new _BaggageImpl(this._entries);
        newBaggage._entries.set(key, entry);
        return newBaggage;
      }
      removeEntry(key) {
        const newBaggage = new _BaggageImpl(this._entries);
        newBaggage._entries.delete(key);
        return newBaggage;
      }
      removeEntries(...keys) {
        const newBaggage = new _BaggageImpl(this._entries);
        for (const key of keys) {
          newBaggage._entries.delete(key);
        }
        return newBaggage;
      }
      clear() {
        return new _BaggageImpl();
      }
    };
    exports.BaggageImpl = BaggageImpl;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/baggage/internal/symbol.js
var require_symbol = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/baggage/internal/symbol.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.baggageEntryMetadataSymbol = void 0;
    exports.baggageEntryMetadataSymbol = /* @__PURE__ */ Symbol("BaggageEntryMetadata");
  }
});

// ../../node_modules/@opentelemetry/api/build/src/baggage/utils.js
var require_utils = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/baggage/utils.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.baggageEntryMetadataFromString = exports.createBaggage = void 0;
    var diag_1 = require_diag();
    var baggage_impl_1 = require_baggage_impl();
    var symbol_1 = require_symbol();
    var diag = diag_1.DiagAPI.instance();
    function createBaggage(entries = {}) {
      return new baggage_impl_1.BaggageImpl(new Map(Object.entries(entries)));
    }
    __name(createBaggage, "createBaggage");
    exports.createBaggage = createBaggage;
    function baggageEntryMetadataFromString(str) {
      if (typeof str !== "string") {
        diag.error(`Cannot create baggage metadata from unknown type: ${typeof str}`);
        str = "";
      }
      return {
        __TYPE__: symbol_1.baggageEntryMetadataSymbol,
        toString() {
          return str;
        }
      };
    }
    __name(baggageEntryMetadataFromString, "baggageEntryMetadataFromString");
    exports.baggageEntryMetadataFromString = baggageEntryMetadataFromString;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/context/context.js
var require_context = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/context/context.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ROOT_CONTEXT = exports.createContextKey = void 0;
    function createContextKey2(description) {
      return Symbol.for(description);
    }
    __name(createContextKey2, "createContextKey");
    exports.createContextKey = createContextKey2;
    var BaseContext = class _BaseContext {
      static {
        __name(this, "BaseContext");
      }
      /**
       * Construct a new context which inherits values from an optional parent context.
       *
       * @param parentContext a context from which to inherit values
       */
      constructor(parentContext) {
        const self2 = this;
        self2._currentContext = parentContext ? new Map(parentContext) : /* @__PURE__ */ new Map();
        self2.getValue = (key) => self2._currentContext.get(key);
        self2.setValue = (key, value) => {
          const context2 = new _BaseContext(self2._currentContext);
          context2._currentContext.set(key, value);
          return context2;
        };
        self2.deleteValue = (key) => {
          const context2 = new _BaseContext(self2._currentContext);
          context2._currentContext.delete(key);
          return context2;
        };
      }
    };
    exports.ROOT_CONTEXT = new BaseContext();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/diag/consoleLogger.js
var require_consoleLogger = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/diag/consoleLogger.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.DiagConsoleLogger = exports._originalConsoleMethods = void 0;
    var consoleMap = [
      { n: "error", c: "error" },
      { n: "warn", c: "warn" },
      { n: "info", c: "info" },
      { n: "debug", c: "debug" },
      { n: "verbose", c: "trace" }
    ];
    exports._originalConsoleMethods = {};
    if (typeof console !== "undefined") {
      const keys = [
        "error",
        "warn",
        "info",
        "debug",
        "trace",
        "log"
      ];
      for (const key of keys) {
        if (typeof console[key] === "function") {
          exports._originalConsoleMethods[key] = console[key];
        }
      }
    }
    var DiagConsoleLogger = class {
      static {
        __name(this, "DiagConsoleLogger");
      }
      constructor() {
        function _consoleFunc(funcName) {
          return function(...args) {
            let theFunc = exports._originalConsoleMethods[funcName];
            if (typeof theFunc !== "function") {
              theFunc = exports._originalConsoleMethods["log"];
            }
            if (typeof theFunc !== "function" && console) {
              theFunc = console[funcName];
              if (typeof theFunc !== "function") {
                theFunc = console.log;
              }
            }
            if (typeof theFunc === "function") {
              return theFunc.apply(console, args);
            }
          };
        }
        __name(_consoleFunc, "_consoleFunc");
        for (let i = 0; i < consoleMap.length; i++) {
          this[consoleMap[i].n] = _consoleFunc(consoleMap[i].c);
        }
      }
    };
    exports.DiagConsoleLogger = DiagConsoleLogger;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/metrics/NoopMeter.js
var require_NoopMeter = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/metrics/NoopMeter.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createNoopMeter = exports.NOOP_OBSERVABLE_UP_DOWN_COUNTER_METRIC = exports.NOOP_OBSERVABLE_GAUGE_METRIC = exports.NOOP_OBSERVABLE_COUNTER_METRIC = exports.NOOP_UP_DOWN_COUNTER_METRIC = exports.NOOP_HISTOGRAM_METRIC = exports.NOOP_GAUGE_METRIC = exports.NOOP_COUNTER_METRIC = exports.NOOP_METER = exports.NoopObservableUpDownCounterMetric = exports.NoopObservableGaugeMetric = exports.NoopObservableCounterMetric = exports.NoopObservableMetric = exports.NoopHistogramMetric = exports.NoopGaugeMetric = exports.NoopUpDownCounterMetric = exports.NoopCounterMetric = exports.NoopMetric = exports.NoopMeter = void 0;
    var NoopMeter = class {
      static {
        __name(this, "NoopMeter");
      }
      constructor() {
      }
      /**
       * @see {@link Meter.createGauge}
       */
      createGauge(_name, _options) {
        return exports.NOOP_GAUGE_METRIC;
      }
      /**
       * @see {@link Meter.createHistogram}
       */
      createHistogram(_name, _options) {
        return exports.NOOP_HISTOGRAM_METRIC;
      }
      /**
       * @see {@link Meter.createCounter}
       */
      createCounter(_name, _options) {
        return exports.NOOP_COUNTER_METRIC;
      }
      /**
       * @see {@link Meter.createUpDownCounter}
       */
      createUpDownCounter(_name, _options) {
        return exports.NOOP_UP_DOWN_COUNTER_METRIC;
      }
      /**
       * @see {@link Meter.createObservableGauge}
       */
      createObservableGauge(_name, _options) {
        return exports.NOOP_OBSERVABLE_GAUGE_METRIC;
      }
      /**
       * @see {@link Meter.createObservableCounter}
       */
      createObservableCounter(_name, _options) {
        return exports.NOOP_OBSERVABLE_COUNTER_METRIC;
      }
      /**
       * @see {@link Meter.createObservableUpDownCounter}
       */
      createObservableUpDownCounter(_name, _options) {
        return exports.NOOP_OBSERVABLE_UP_DOWN_COUNTER_METRIC;
      }
      /**
       * @see {@link Meter.addBatchObservableCallback}
       */
      addBatchObservableCallback(_callback, _observables) {
      }
      /**
       * @see {@link Meter.removeBatchObservableCallback}
       */
      removeBatchObservableCallback(_callback) {
      }
    };
    exports.NoopMeter = NoopMeter;
    var NoopMetric = class {
      static {
        __name(this, "NoopMetric");
      }
    };
    exports.NoopMetric = NoopMetric;
    var NoopCounterMetric = class extends NoopMetric {
      static {
        __name(this, "NoopCounterMetric");
      }
      add(_value, _attributes) {
      }
    };
    exports.NoopCounterMetric = NoopCounterMetric;
    var NoopUpDownCounterMetric = class extends NoopMetric {
      static {
        __name(this, "NoopUpDownCounterMetric");
      }
      add(_value, _attributes) {
      }
    };
    exports.NoopUpDownCounterMetric = NoopUpDownCounterMetric;
    var NoopGaugeMetric = class extends NoopMetric {
      static {
        __name(this, "NoopGaugeMetric");
      }
      record(_value, _attributes) {
      }
    };
    exports.NoopGaugeMetric = NoopGaugeMetric;
    var NoopHistogramMetric = class extends NoopMetric {
      static {
        __name(this, "NoopHistogramMetric");
      }
      record(_value, _attributes) {
      }
    };
    exports.NoopHistogramMetric = NoopHistogramMetric;
    var NoopObservableMetric = class {
      static {
        __name(this, "NoopObservableMetric");
      }
      addCallback(_callback) {
      }
      removeCallback(_callback) {
      }
    };
    exports.NoopObservableMetric = NoopObservableMetric;
    var NoopObservableCounterMetric = class extends NoopObservableMetric {
      static {
        __name(this, "NoopObservableCounterMetric");
      }
    };
    exports.NoopObservableCounterMetric = NoopObservableCounterMetric;
    var NoopObservableGaugeMetric = class extends NoopObservableMetric {
      static {
        __name(this, "NoopObservableGaugeMetric");
      }
    };
    exports.NoopObservableGaugeMetric = NoopObservableGaugeMetric;
    var NoopObservableUpDownCounterMetric = class extends NoopObservableMetric {
      static {
        __name(this, "NoopObservableUpDownCounterMetric");
      }
    };
    exports.NoopObservableUpDownCounterMetric = NoopObservableUpDownCounterMetric;
    exports.NOOP_METER = new NoopMeter();
    exports.NOOP_COUNTER_METRIC = new NoopCounterMetric();
    exports.NOOP_GAUGE_METRIC = new NoopGaugeMetric();
    exports.NOOP_HISTOGRAM_METRIC = new NoopHistogramMetric();
    exports.NOOP_UP_DOWN_COUNTER_METRIC = new NoopUpDownCounterMetric();
    exports.NOOP_OBSERVABLE_COUNTER_METRIC = new NoopObservableCounterMetric();
    exports.NOOP_OBSERVABLE_GAUGE_METRIC = new NoopObservableGaugeMetric();
    exports.NOOP_OBSERVABLE_UP_DOWN_COUNTER_METRIC = new NoopObservableUpDownCounterMetric();
    function createNoopMeter() {
      return exports.NOOP_METER;
    }
    __name(createNoopMeter, "createNoopMeter");
    exports.createNoopMeter = createNoopMeter;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/metrics/Metric.js
var require_Metric = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/metrics/Metric.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ValueType = void 0;
    var ValueType;
    (function(ValueType2) {
      ValueType2[ValueType2["INT"] = 0] = "INT";
      ValueType2[ValueType2["DOUBLE"] = 1] = "DOUBLE";
    })(ValueType = exports.ValueType || (exports.ValueType = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/propagation/TextMapPropagator.js
var require_TextMapPropagator = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/propagation/TextMapPropagator.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.defaultTextMapSetter = exports.defaultTextMapGetter = void 0;
    exports.defaultTextMapGetter = {
      get(carrier, key) {
        if (carrier == null) {
          return void 0;
        }
        return carrier[key];
      },
      keys(carrier) {
        if (carrier == null) {
          return [];
        }
        return Object.keys(carrier);
      }
    };
    exports.defaultTextMapSetter = {
      set(carrier, key, value) {
        if (carrier == null) {
          return;
        }
        carrier[key] = value;
      }
    };
  }
});

// ../../node_modules/@opentelemetry/api/build/src/context/NoopContextManager.js
var require_NoopContextManager = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/context/NoopContextManager.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NoopContextManager = void 0;
    var context_1 = require_context();
    var NoopContextManager = class {
      static {
        __name(this, "NoopContextManager");
      }
      active() {
        return context_1.ROOT_CONTEXT;
      }
      with(_context, fn2, thisArg, ...args) {
        return fn2.call(thisArg, ...args);
      }
      bind(_context, target) {
        return target;
      }
      enable() {
        return this;
      }
      disable() {
        return this;
      }
    };
    exports.NoopContextManager = NoopContextManager;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/api/context.js
var require_context2 = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/api/context.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ContextAPI = void 0;
    var NoopContextManager_1 = require_NoopContextManager();
    var global_utils_1 = require_global_utils();
    var diag_1 = require_diag();
    var API_NAME = "context";
    var NOOP_CONTEXT_MANAGER = new NoopContextManager_1.NoopContextManager();
    var ContextAPI = class _ContextAPI {
      static {
        __name(this, "ContextAPI");
      }
      /** Empty private constructor prevents end users from constructing a new instance of the API */
      constructor() {
      }
      /** Get the singleton instance of the Context API */
      static getInstance() {
        if (!this._instance) {
          this._instance = new _ContextAPI();
        }
        return this._instance;
      }
      /**
       * Set the current context manager.
       *
       * @returns true if the context manager was successfully registered, else false
       */
      setGlobalContextManager(contextManager) {
        return (0, global_utils_1.registerGlobal)(API_NAME, contextManager, diag_1.DiagAPI.instance());
      }
      /**
       * Get the currently active context
       */
      active() {
        return this._getContextManager().active();
      }
      /**
       * Execute a function with an active context
       *
       * @param context context to be active during function execution
       * @param fn function to execute in a context
       * @param thisArg optional receiver to be used for calling fn
       * @param args optional arguments forwarded to fn
       */
      with(context2, fn2, thisArg, ...args) {
        return this._getContextManager().with(context2, fn2, thisArg, ...args);
      }
      /**
       * Bind a context to a target function or event emitter
       *
       * @param context context to bind to the event emitter or function. Defaults to the currently active context
       * @param target function or event emitter to bind
       */
      bind(context2, target) {
        return this._getContextManager().bind(context2, target);
      }
      _getContextManager() {
        return (0, global_utils_1.getGlobal)(API_NAME) || NOOP_CONTEXT_MANAGER;
      }
      /** Disable and remove the global context manager */
      disable() {
        this._getContextManager().disable();
        (0, global_utils_1.unregisterGlobal)(API_NAME, diag_1.DiagAPI.instance());
      }
    };
    exports.ContextAPI = ContextAPI;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/trace_flags.js
var require_trace_flags = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/trace_flags.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.TraceFlags = void 0;
    var TraceFlags4;
    (function(TraceFlags5) {
      TraceFlags5[TraceFlags5["NONE"] = 0] = "NONE";
      TraceFlags5[TraceFlags5["SAMPLED"] = 1] = "SAMPLED";
    })(TraceFlags4 = exports.TraceFlags || (exports.TraceFlags = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/invalid-span-constants.js
var require_invalid_span_constants = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/invalid-span-constants.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.INVALID_SPAN_CONTEXT = exports.INVALID_TRACEID = exports.INVALID_SPANID = void 0;
    var trace_flags_1 = require_trace_flags();
    exports.INVALID_SPANID = "0000000000000000";
    exports.INVALID_TRACEID = "00000000000000000000000000000000";
    exports.INVALID_SPAN_CONTEXT = {
      traceId: exports.INVALID_TRACEID,
      spanId: exports.INVALID_SPANID,
      traceFlags: trace_flags_1.TraceFlags.NONE
    };
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/NonRecordingSpan.js
var require_NonRecordingSpan = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/NonRecordingSpan.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NonRecordingSpan = void 0;
    var invalid_span_constants_1 = require_invalid_span_constants();
    var NonRecordingSpan = class {
      static {
        __name(this, "NonRecordingSpan");
      }
      constructor(spanContext = invalid_span_constants_1.INVALID_SPAN_CONTEXT) {
        this._spanContext = spanContext;
      }
      // Returns a SpanContext.
      spanContext() {
        return this._spanContext;
      }
      // By default does nothing
      setAttribute(_key, _value) {
        return this;
      }
      // By default does nothing
      setAttributes(_attributes) {
        return this;
      }
      // By default does nothing
      addEvent(_name, _attributes) {
        return this;
      }
      addLink(_link) {
        return this;
      }
      addLinks(_links) {
        return this;
      }
      // By default does nothing
      setStatus(_status) {
        return this;
      }
      // By default does nothing
      updateName(_name) {
        return this;
      }
      // By default does nothing
      end(_endTime) {
      }
      // isRecording always returns false for NonRecordingSpan.
      isRecording() {
        return false;
      }
      // By default does nothing
      recordException(_exception, _time) {
      }
    };
    exports.NonRecordingSpan = NonRecordingSpan;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/context-utils.js
var require_context_utils = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/context-utils.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.getSpanContext = exports.setSpanContext = exports.deleteSpan = exports.setSpan = exports.getActiveSpan = exports.getSpan = void 0;
    var context_1 = require_context();
    var NonRecordingSpan_1 = require_NonRecordingSpan();
    var context_2 = require_context2();
    var SPAN_KEY = (0, context_1.createContextKey)("OpenTelemetry Context Key SPAN");
    function getSpan(context2) {
      return context2.getValue(SPAN_KEY) || void 0;
    }
    __name(getSpan, "getSpan");
    exports.getSpan = getSpan;
    function getActiveSpan2() {
      return getSpan(context_2.ContextAPI.getInstance().active());
    }
    __name(getActiveSpan2, "getActiveSpan");
    exports.getActiveSpan = getActiveSpan2;
    function setSpan(context2, span) {
      return context2.setValue(SPAN_KEY, span);
    }
    __name(setSpan, "setSpan");
    exports.setSpan = setSpan;
    function deleteSpan(context2) {
      return context2.deleteValue(SPAN_KEY);
    }
    __name(deleteSpan, "deleteSpan");
    exports.deleteSpan = deleteSpan;
    function setSpanContext(context2, spanContext) {
      return setSpan(context2, new NonRecordingSpan_1.NonRecordingSpan(spanContext));
    }
    __name(setSpanContext, "setSpanContext");
    exports.setSpanContext = setSpanContext;
    function getSpanContext(context2) {
      var _a;
      return (_a = getSpan(context2)) === null || _a === void 0 ? void 0 : _a.spanContext();
    }
    __name(getSpanContext, "getSpanContext");
    exports.getSpanContext = getSpanContext;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/spancontext-utils.js
var require_spancontext_utils = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/spancontext-utils.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.wrapSpanContext = exports.isSpanContextValid = exports.isValidSpanId = exports.isValidTraceId = void 0;
    var invalid_span_constants_1 = require_invalid_span_constants();
    var NonRecordingSpan_1 = require_NonRecordingSpan();
    var isHex = new Uint8Array([
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      1,
      1
    ]);
    function isValidHex(id2, length) {
      if (typeof id2 !== "string" || id2.length !== length)
        return false;
      let r = 0;
      for (let i = 0; i < id2.length; i += 4) {
        r += (isHex[id2.charCodeAt(i)] | 0) + (isHex[id2.charCodeAt(i + 1)] | 0) + (isHex[id2.charCodeAt(i + 2)] | 0) + (isHex[id2.charCodeAt(i + 3)] | 0);
      }
      return r === length;
    }
    __name(isValidHex, "isValidHex");
    function isValidTraceId(traceId) {
      return isValidHex(traceId, 32) && traceId !== invalid_span_constants_1.INVALID_TRACEID;
    }
    __name(isValidTraceId, "isValidTraceId");
    exports.isValidTraceId = isValidTraceId;
    function isValidSpanId(spanId) {
      return isValidHex(spanId, 16) && spanId !== invalid_span_constants_1.INVALID_SPANID;
    }
    __name(isValidSpanId, "isValidSpanId");
    exports.isValidSpanId = isValidSpanId;
    function isSpanContextValid2(spanContext) {
      return isValidTraceId(spanContext.traceId) && isValidSpanId(spanContext.spanId);
    }
    __name(isSpanContextValid2, "isSpanContextValid");
    exports.isSpanContextValid = isSpanContextValid2;
    function wrapSpanContext(spanContext) {
      return new NonRecordingSpan_1.NonRecordingSpan(spanContext);
    }
    __name(wrapSpanContext, "wrapSpanContext");
    exports.wrapSpanContext = wrapSpanContext;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/NoopTracer.js
var require_NoopTracer = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/NoopTracer.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NoopTracer = void 0;
    var context_1 = require_context2();
    var context_utils_1 = require_context_utils();
    var NonRecordingSpan_1 = require_NonRecordingSpan();
    var spancontext_utils_1 = require_spancontext_utils();
    var contextApi = context_1.ContextAPI.getInstance();
    var NoopTracer = class {
      static {
        __name(this, "NoopTracer");
      }
      // startSpan starts a noop span.
      startSpan(name, options, context2 = contextApi.active()) {
        const root = Boolean(options === null || options === void 0 ? void 0 : options.root);
        if (root) {
          return new NonRecordingSpan_1.NonRecordingSpan();
        }
        const parentFromContext = context2 && (0, context_utils_1.getSpanContext)(context2);
        if (isSpanContext(parentFromContext) && (0, spancontext_utils_1.isSpanContextValid)(parentFromContext)) {
          return new NonRecordingSpan_1.NonRecordingSpan(parentFromContext);
        } else {
          return new NonRecordingSpan_1.NonRecordingSpan();
        }
      }
      startActiveSpan(name, arg2, arg3, arg4) {
        let opts;
        let ctx;
        let fn2;
        if (arguments.length < 2) {
          return;
        } else if (arguments.length === 2) {
          fn2 = arg2;
        } else if (arguments.length === 3) {
          opts = arg2;
          fn2 = arg3;
        } else {
          opts = arg2;
          ctx = arg3;
          fn2 = arg4;
        }
        const parentContext = ctx !== null && ctx !== void 0 ? ctx : contextApi.active();
        const span = this.startSpan(name, opts, parentContext);
        const contextWithSpanSet = (0, context_utils_1.setSpan)(parentContext, span);
        return contextApi.with(contextWithSpanSet, fn2, void 0, span);
      }
    };
    exports.NoopTracer = NoopTracer;
    function isSpanContext(spanContext) {
      return spanContext !== null && typeof spanContext === "object" && "spanId" in spanContext && typeof spanContext["spanId"] === "string" && "traceId" in spanContext && typeof spanContext["traceId"] === "string" && "traceFlags" in spanContext && typeof spanContext["traceFlags"] === "number";
    }
    __name(isSpanContext, "isSpanContext");
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/ProxyTracer.js
var require_ProxyTracer = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/ProxyTracer.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ProxyTracer = void 0;
    var NoopTracer_1 = require_NoopTracer();
    var NOOP_TRACER = new NoopTracer_1.NoopTracer();
    var ProxyTracer = class {
      static {
        __name(this, "ProxyTracer");
      }
      constructor(provider, name, version, options) {
        this._provider = provider;
        this.name = name;
        this.version = version;
        this.options = options;
      }
      startSpan(name, options, context2) {
        return this._getTracer().startSpan(name, options, context2);
      }
      startActiveSpan(_name, _options, _context, _fn) {
        const tracer = this._getTracer();
        return Reflect.apply(tracer.startActiveSpan, tracer, arguments);
      }
      /**
       * Try to get a tracer from the proxy tracer provider.
       * If the proxy tracer provider has no delegate, return a noop tracer.
       */
      _getTracer() {
        if (this._delegate) {
          return this._delegate;
        }
        const tracer = this._provider.getDelegateTracer(this.name, this.version, this.options);
        if (!tracer) {
          return NOOP_TRACER;
        }
        this._delegate = tracer;
        return this._delegate;
      }
    };
    exports.ProxyTracer = ProxyTracer;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/NoopTracerProvider.js
var require_NoopTracerProvider = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/NoopTracerProvider.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NoopTracerProvider = void 0;
    var NoopTracer_1 = require_NoopTracer();
    var NoopTracerProvider = class {
      static {
        __name(this, "NoopTracerProvider");
      }
      getTracer(_name, _version, _options) {
        return new NoopTracer_1.NoopTracer();
      }
    };
    exports.NoopTracerProvider = NoopTracerProvider;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/ProxyTracerProvider.js
var require_ProxyTracerProvider = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/ProxyTracerProvider.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ProxyTracerProvider = void 0;
    var ProxyTracer_1 = require_ProxyTracer();
    var NoopTracerProvider_1 = require_NoopTracerProvider();
    var NOOP_TRACER_PROVIDER = new NoopTracerProvider_1.NoopTracerProvider();
    var ProxyTracerProvider = class {
      static {
        __name(this, "ProxyTracerProvider");
      }
      /**
       * Get a {@link ProxyTracer}
       */
      getTracer(name, version, options) {
        var _a;
        return (_a = this.getDelegateTracer(name, version, options)) !== null && _a !== void 0 ? _a : new ProxyTracer_1.ProxyTracer(this, name, version, options);
      }
      getDelegate() {
        var _a;
        return (_a = this._delegate) !== null && _a !== void 0 ? _a : NOOP_TRACER_PROVIDER;
      }
      /**
       * Set the delegate tracer provider
       */
      setDelegate(delegate) {
        this._delegate = delegate;
      }
      getDelegateTracer(name, version, options) {
        var _a;
        return (_a = this._delegate) === null || _a === void 0 ? void 0 : _a.getTracer(name, version, options);
      }
    };
    exports.ProxyTracerProvider = ProxyTracerProvider;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/SamplingResult.js
var require_SamplingResult = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/SamplingResult.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.SamplingDecision = void 0;
    var SamplingDecision;
    (function(SamplingDecision2) {
      SamplingDecision2[SamplingDecision2["NOT_RECORD"] = 0] = "NOT_RECORD";
      SamplingDecision2[SamplingDecision2["RECORD"] = 1] = "RECORD";
      SamplingDecision2[SamplingDecision2["RECORD_AND_SAMPLED"] = 2] = "RECORD_AND_SAMPLED";
    })(SamplingDecision = exports.SamplingDecision || (exports.SamplingDecision = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/span_kind.js
var require_span_kind = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/span_kind.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.SpanKind = void 0;
    var SpanKind;
    (function(SpanKind2) {
      SpanKind2[SpanKind2["INTERNAL"] = 0] = "INTERNAL";
      SpanKind2[SpanKind2["SERVER"] = 1] = "SERVER";
      SpanKind2[SpanKind2["CLIENT"] = 2] = "CLIENT";
      SpanKind2[SpanKind2["PRODUCER"] = 3] = "PRODUCER";
      SpanKind2[SpanKind2["CONSUMER"] = 4] = "CONSUMER";
    })(SpanKind = exports.SpanKind || (exports.SpanKind = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/status.js
var require_status = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/status.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.SpanStatusCode = void 0;
    var SpanStatusCode;
    (function(SpanStatusCode2) {
      SpanStatusCode2[SpanStatusCode2["UNSET"] = 0] = "UNSET";
      SpanStatusCode2[SpanStatusCode2["OK"] = 1] = "OK";
      SpanStatusCode2[SpanStatusCode2["ERROR"] = 2] = "ERROR";
    })(SpanStatusCode = exports.SpanStatusCode || (exports.SpanStatusCode = {}));
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/internal/tracestate-validators.js
var require_tracestate_validators = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/internal/tracestate-validators.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.validateValue = exports.validateKey = void 0;
    var VALID_KEY_CHAR_RANGE = "[_0-9a-z-*/]";
    var VALID_KEY = `[a-z]${VALID_KEY_CHAR_RANGE}{0,255}`;
    var VALID_VENDOR_KEY = `[a-z0-9]${VALID_KEY_CHAR_RANGE}{0,240}@[a-z]${VALID_KEY_CHAR_RANGE}{0,13}`;
    var VALID_KEY_REGEX = new RegExp(`^(?:${VALID_KEY}|${VALID_VENDOR_KEY})$`);
    var VALID_VALUE_BASE_REGEX = /^[ -~]{0,255}[!-~]$/;
    var INVALID_VALUE_COMMA_EQUAL_REGEX = /,|=/;
    function validateKey(key) {
      return VALID_KEY_REGEX.test(key);
    }
    __name(validateKey, "validateKey");
    exports.validateKey = validateKey;
    function validateValue(value) {
      return VALID_VALUE_BASE_REGEX.test(value) && !INVALID_VALUE_COMMA_EQUAL_REGEX.test(value);
    }
    __name(validateValue, "validateValue");
    exports.validateValue = validateValue;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/internal/tracestate-impl.js
var require_tracestate_impl = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/internal/tracestate-impl.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.TraceStateImpl = void 0;
    var tracestate_validators_1 = require_tracestate_validators();
    var MAX_TRACE_STATE_ITEMS = 32;
    var MAX_TRACE_STATE_LEN = 512;
    var LIST_MEMBERS_SEPARATOR = ",";
    var LIST_MEMBER_KEY_VALUE_SPLITTER = "=";
    var TraceStateImpl = class _TraceStateImpl {
      static {
        __name(this, "TraceStateImpl");
      }
      constructor(rawTraceState) {
        this._internalState = /* @__PURE__ */ new Map();
        if (rawTraceState)
          this._parse(rawTraceState);
      }
      set(key, value) {
        const traceState = this._clone();
        if (traceState._internalState.has(key)) {
          traceState._internalState.delete(key);
        }
        traceState._internalState.set(key, value);
        return traceState;
      }
      unset(key) {
        const traceState = this._clone();
        traceState._internalState.delete(key);
        return traceState;
      }
      get(key) {
        return this._internalState.get(key);
      }
      serialize() {
        return Array.from(this._internalState.keys()).reduceRight((agg, key) => {
          agg.push(key + LIST_MEMBER_KEY_VALUE_SPLITTER + this.get(key));
          return agg;
        }, []).join(LIST_MEMBERS_SEPARATOR);
      }
      _parse(rawTraceState) {
        if (rawTraceState.length > MAX_TRACE_STATE_LEN)
          return;
        this._internalState = rawTraceState.split(LIST_MEMBERS_SEPARATOR).reduceRight((agg, part) => {
          const listMember = part.trim();
          const i = listMember.indexOf(LIST_MEMBER_KEY_VALUE_SPLITTER);
          if (i !== -1) {
            const key = listMember.slice(0, i);
            const value = listMember.slice(i + 1, part.length);
            if ((0, tracestate_validators_1.validateKey)(key) && (0, tracestate_validators_1.validateValue)(value)) {
              agg.set(key, value);
            } else {
            }
          }
          return agg;
        }, /* @__PURE__ */ new Map());
        if (this._internalState.size > MAX_TRACE_STATE_ITEMS) {
          this._internalState = new Map(Array.from(this._internalState.entries()).reverse().slice(0, MAX_TRACE_STATE_ITEMS));
        }
      }
      // @ts-expect-error TS6133 Accessed in tests only.
      _keys() {
        return Array.from(this._internalState.keys()).reverse();
      }
      _clone() {
        const traceState = new _TraceStateImpl();
        traceState._internalState = new Map(this._internalState);
        return traceState;
      }
    };
    exports.TraceStateImpl = TraceStateImpl;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace/internal/utils.js
var require_utils2 = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace/internal/utils.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createTraceState = void 0;
    var tracestate_impl_1 = require_tracestate_impl();
    function createTraceState(rawTraceState) {
      return new tracestate_impl_1.TraceStateImpl(rawTraceState);
    }
    __name(createTraceState, "createTraceState");
    exports.createTraceState = createTraceState;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/context-api.js
var require_context_api = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/context-api.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.context = void 0;
    var context_1 = require_context2();
    exports.context = context_1.ContextAPI.getInstance();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/diag-api.js
var require_diag_api = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/diag-api.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.diag = void 0;
    var diag_1 = require_diag();
    exports.diag = diag_1.DiagAPI.instance();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/metrics/NoopMeterProvider.js
var require_NoopMeterProvider = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/metrics/NoopMeterProvider.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NOOP_METER_PROVIDER = exports.NoopMeterProvider = void 0;
    var NoopMeter_1 = require_NoopMeter();
    var NoopMeterProvider = class {
      static {
        __name(this, "NoopMeterProvider");
      }
      getMeter(_name, _version, _options) {
        return NoopMeter_1.NOOP_METER;
      }
    };
    exports.NoopMeterProvider = NoopMeterProvider;
    exports.NOOP_METER_PROVIDER = new NoopMeterProvider();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/api/metrics.js
var require_metrics = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/api/metrics.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.MetricsAPI = void 0;
    var NoopMeterProvider_1 = require_NoopMeterProvider();
    var global_utils_1 = require_global_utils();
    var diag_1 = require_diag();
    var API_NAME = "metrics";
    var MetricsAPI = class _MetricsAPI {
      static {
        __name(this, "MetricsAPI");
      }
      /** Empty private constructor prevents end users from constructing a new instance of the API */
      constructor() {
      }
      /** Get the singleton instance of the Metrics API */
      static getInstance() {
        if (!this._instance) {
          this._instance = new _MetricsAPI();
        }
        return this._instance;
      }
      /**
       * Set the current global meter provider.
       * Returns true if the meter provider was successfully registered, else false.
       */
      setGlobalMeterProvider(provider) {
        return (0, global_utils_1.registerGlobal)(API_NAME, provider, diag_1.DiagAPI.instance());
      }
      /**
       * Returns the global meter provider.
       */
      getMeterProvider() {
        return (0, global_utils_1.getGlobal)(API_NAME) || NoopMeterProvider_1.NOOP_METER_PROVIDER;
      }
      /**
       * Returns a meter from the global meter provider.
       */
      getMeter(name, version, options) {
        return this.getMeterProvider().getMeter(name, version, options);
      }
      /** Remove the global meter provider */
      disable() {
        (0, global_utils_1.unregisterGlobal)(API_NAME, diag_1.DiagAPI.instance());
      }
    };
    exports.MetricsAPI = MetricsAPI;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/metrics-api.js
var require_metrics_api = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/metrics-api.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.metrics = void 0;
    var metrics_1 = require_metrics();
    exports.metrics = metrics_1.MetricsAPI.getInstance();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/propagation/NoopTextMapPropagator.js
var require_NoopTextMapPropagator = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/propagation/NoopTextMapPropagator.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.NoopTextMapPropagator = void 0;
    var NoopTextMapPropagator = class {
      static {
        __name(this, "NoopTextMapPropagator");
      }
      /** Noop inject function does nothing */
      inject(_context, _carrier) {
      }
      /** Noop extract function does nothing and returns the input context */
      extract(context2, _carrier) {
        return context2;
      }
      fields() {
        return [];
      }
    };
    exports.NoopTextMapPropagator = NoopTextMapPropagator;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/baggage/context-helpers.js
var require_context_helpers = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/baggage/context-helpers.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.deleteBaggage = exports.setBaggage = exports.getActiveBaggage = exports.getBaggage = void 0;
    var context_1 = require_context2();
    var context_2 = require_context();
    var BAGGAGE_KEY = (0, context_2.createContextKey)("OpenTelemetry Baggage Key");
    function getBaggage(context2) {
      return context2.getValue(BAGGAGE_KEY) || void 0;
    }
    __name(getBaggage, "getBaggage");
    exports.getBaggage = getBaggage;
    function getActiveBaggage() {
      return getBaggage(context_1.ContextAPI.getInstance().active());
    }
    __name(getActiveBaggage, "getActiveBaggage");
    exports.getActiveBaggage = getActiveBaggage;
    function setBaggage(context2, baggage) {
      return context2.setValue(BAGGAGE_KEY, baggage);
    }
    __name(setBaggage, "setBaggage");
    exports.setBaggage = setBaggage;
    function deleteBaggage(context2) {
      return context2.deleteValue(BAGGAGE_KEY);
    }
    __name(deleteBaggage, "deleteBaggage");
    exports.deleteBaggage = deleteBaggage;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/api/propagation.js
var require_propagation = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/api/propagation.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.PropagationAPI = void 0;
    var global_utils_1 = require_global_utils();
    var NoopTextMapPropagator_1 = require_NoopTextMapPropagator();
    var TextMapPropagator_1 = require_TextMapPropagator();
    var context_helpers_1 = require_context_helpers();
    var utils_1 = require_utils();
    var diag_1 = require_diag();
    var API_NAME = "propagation";
    var NOOP_TEXT_MAP_PROPAGATOR = new NoopTextMapPropagator_1.NoopTextMapPropagator();
    var PropagationAPI = class _PropagationAPI {
      static {
        __name(this, "PropagationAPI");
      }
      /** Empty private constructor prevents end users from constructing a new instance of the API */
      constructor() {
        this.createBaggage = utils_1.createBaggage;
        this.getBaggage = context_helpers_1.getBaggage;
        this.getActiveBaggage = context_helpers_1.getActiveBaggage;
        this.setBaggage = context_helpers_1.setBaggage;
        this.deleteBaggage = context_helpers_1.deleteBaggage;
      }
      /** Get the singleton instance of the Propagator API */
      static getInstance() {
        if (!this._instance) {
          this._instance = new _PropagationAPI();
        }
        return this._instance;
      }
      /**
       * Set the current propagator.
       *
       * @returns true if the propagator was successfully registered, else false
       */
      setGlobalPropagator(propagator) {
        return (0, global_utils_1.registerGlobal)(API_NAME, propagator, diag_1.DiagAPI.instance());
      }
      /**
       * Inject context into a carrier to be propagated inter-process
       *
       * @param context Context carrying tracing data to inject
       * @param carrier carrier to inject context into
       * @param setter Function used to set values on the carrier
       */
      inject(context2, carrier, setter = TextMapPropagator_1.defaultTextMapSetter) {
        return this._getGlobalPropagator().inject(context2, carrier, setter);
      }
      /**
       * Extract context from a carrier
       *
       * @param context Context which the newly created context will inherit from
       * @param carrier Carrier to extract context from
       * @param getter Function used to extract keys from a carrier
       */
      extract(context2, carrier, getter = TextMapPropagator_1.defaultTextMapGetter) {
        return this._getGlobalPropagator().extract(context2, carrier, getter);
      }
      /**
       * Return a list of all fields which may be used by the propagator.
       */
      fields() {
        return this._getGlobalPropagator().fields();
      }
      /** Remove the global propagator */
      disable() {
        (0, global_utils_1.unregisterGlobal)(API_NAME, diag_1.DiagAPI.instance());
      }
      _getGlobalPropagator() {
        return (0, global_utils_1.getGlobal)(API_NAME) || NOOP_TEXT_MAP_PROPAGATOR;
      }
    };
    exports.PropagationAPI = PropagationAPI;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/propagation-api.js
var require_propagation_api = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/propagation-api.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.propagation = void 0;
    var propagation_1 = require_propagation();
    exports.propagation = propagation_1.PropagationAPI.getInstance();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/api/trace.js
var require_trace = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/api/trace.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.TraceAPI = void 0;
    var global_utils_1 = require_global_utils();
    var ProxyTracerProvider_1 = require_ProxyTracerProvider();
    var spancontext_utils_1 = require_spancontext_utils();
    var context_utils_1 = require_context_utils();
    var diag_1 = require_diag();
    var API_NAME = "trace";
    var TraceAPI = class _TraceAPI {
      static {
        __name(this, "TraceAPI");
      }
      /** Empty private constructor prevents end users from constructing a new instance of the API */
      constructor() {
        this._proxyTracerProvider = new ProxyTracerProvider_1.ProxyTracerProvider();
        this.wrapSpanContext = spancontext_utils_1.wrapSpanContext;
        this.isSpanContextValid = spancontext_utils_1.isSpanContextValid;
        this.deleteSpan = context_utils_1.deleteSpan;
        this.getSpan = context_utils_1.getSpan;
        this.getActiveSpan = context_utils_1.getActiveSpan;
        this.getSpanContext = context_utils_1.getSpanContext;
        this.setSpan = context_utils_1.setSpan;
        this.setSpanContext = context_utils_1.setSpanContext;
      }
      /** Get the singleton instance of the Trace API */
      static getInstance() {
        if (!this._instance) {
          this._instance = new _TraceAPI();
        }
        return this._instance;
      }
      /**
       * Set the current global tracer.
       *
       * @returns true if the tracer provider was successfully registered, else false
       */
      setGlobalTracerProvider(provider) {
        const success = (0, global_utils_1.registerGlobal)(API_NAME, this._proxyTracerProvider, diag_1.DiagAPI.instance());
        if (success) {
          this._proxyTracerProvider.setDelegate(provider);
        }
        return success;
      }
      /**
       * Returns the global tracer provider.
       */
      getTracerProvider() {
        return (0, global_utils_1.getGlobal)(API_NAME) || this._proxyTracerProvider;
      }
      /**
       * Returns a tracer from the global tracer provider.
       */
      getTracer(name, version) {
        return this.getTracerProvider().getTracer(name, version);
      }
      /** Remove the global tracer provider */
      disable() {
        (0, global_utils_1.unregisterGlobal)(API_NAME, diag_1.DiagAPI.instance());
        this._proxyTracerProvider = new ProxyTracerProvider_1.ProxyTracerProvider();
      }
    };
    exports.TraceAPI = TraceAPI;
  }
});

// ../../node_modules/@opentelemetry/api/build/src/trace-api.js
var require_trace_api = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/trace-api.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.trace = void 0;
    var trace_1 = require_trace();
    exports.trace = trace_1.TraceAPI.getInstance();
  }
});

// ../../node_modules/@opentelemetry/api/build/src/index.js
var require_src = __commonJS({
  "../../node_modules/@opentelemetry/api/build/src/index.js"(exports) {
    "use strict";
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.trace = exports.propagation = exports.metrics = exports.diag = exports.context = exports.INVALID_SPAN_CONTEXT = exports.INVALID_TRACEID = exports.INVALID_SPANID = exports.isValidSpanId = exports.isValidTraceId = exports.isSpanContextValid = exports.createTraceState = exports.TraceFlags = exports.SpanStatusCode = exports.SpanKind = exports.SamplingDecision = exports.ProxyTracerProvider = exports.ProxyTracer = exports.defaultTextMapSetter = exports.defaultTextMapGetter = exports.ValueType = exports.createNoopMeter = exports.DiagLogLevel = exports.DiagConsoleLogger = exports.ROOT_CONTEXT = exports.createContextKey = exports.baggageEntryMetadataFromString = void 0;
    var utils_1 = require_utils();
    Object.defineProperty(exports, "baggageEntryMetadataFromString", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return utils_1.baggageEntryMetadataFromString;
    }, "get") });
    var context_1 = require_context();
    Object.defineProperty(exports, "createContextKey", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return context_1.createContextKey;
    }, "get") });
    Object.defineProperty(exports, "ROOT_CONTEXT", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return context_1.ROOT_CONTEXT;
    }, "get") });
    var consoleLogger_1 = require_consoleLogger();
    Object.defineProperty(exports, "DiagConsoleLogger", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return consoleLogger_1.DiagConsoleLogger;
    }, "get") });
    var types_1 = require_types();
    Object.defineProperty(exports, "DiagLogLevel", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return types_1.DiagLogLevel;
    }, "get") });
    var NoopMeter_1 = require_NoopMeter();
    Object.defineProperty(exports, "createNoopMeter", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return NoopMeter_1.createNoopMeter;
    }, "get") });
    var Metric_1 = require_Metric();
    Object.defineProperty(exports, "ValueType", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return Metric_1.ValueType;
    }, "get") });
    var TextMapPropagator_1 = require_TextMapPropagator();
    Object.defineProperty(exports, "defaultTextMapGetter", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return TextMapPropagator_1.defaultTextMapGetter;
    }, "get") });
    Object.defineProperty(exports, "defaultTextMapSetter", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return TextMapPropagator_1.defaultTextMapSetter;
    }, "get") });
    var ProxyTracer_1 = require_ProxyTracer();
    Object.defineProperty(exports, "ProxyTracer", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return ProxyTracer_1.ProxyTracer;
    }, "get") });
    var ProxyTracerProvider_1 = require_ProxyTracerProvider();
    Object.defineProperty(exports, "ProxyTracerProvider", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return ProxyTracerProvider_1.ProxyTracerProvider;
    }, "get") });
    var SamplingResult_1 = require_SamplingResult();
    Object.defineProperty(exports, "SamplingDecision", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return SamplingResult_1.SamplingDecision;
    }, "get") });
    var span_kind_1 = require_span_kind();
    Object.defineProperty(exports, "SpanKind", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return span_kind_1.SpanKind;
    }, "get") });
    var status_1 = require_status();
    Object.defineProperty(exports, "SpanStatusCode", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return status_1.SpanStatusCode;
    }, "get") });
    var trace_flags_1 = require_trace_flags();
    Object.defineProperty(exports, "TraceFlags", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return trace_flags_1.TraceFlags;
    }, "get") });
    var utils_2 = require_utils2();
    Object.defineProperty(exports, "createTraceState", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return utils_2.createTraceState;
    }, "get") });
    var spancontext_utils_1 = require_spancontext_utils();
    Object.defineProperty(exports, "isSpanContextValid", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return spancontext_utils_1.isSpanContextValid;
    }, "get") });
    Object.defineProperty(exports, "isValidTraceId", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return spancontext_utils_1.isValidTraceId;
    }, "get") });
    Object.defineProperty(exports, "isValidSpanId", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return spancontext_utils_1.isValidSpanId;
    }, "get") });
    var invalid_span_constants_1 = require_invalid_span_constants();
    Object.defineProperty(exports, "INVALID_SPANID", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return invalid_span_constants_1.INVALID_SPANID;
    }, "get") });
    Object.defineProperty(exports, "INVALID_TRACEID", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return invalid_span_constants_1.INVALID_TRACEID;
    }, "get") });
    Object.defineProperty(exports, "INVALID_SPAN_CONTEXT", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return invalid_span_constants_1.INVALID_SPAN_CONTEXT;
    }, "get") });
    var context_api_1 = require_context_api();
    Object.defineProperty(exports, "context", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return context_api_1.context;
    }, "get") });
    var diag_api_1 = require_diag_api();
    Object.defineProperty(exports, "diag", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return diag_api_1.diag;
    }, "get") });
    var metrics_api_1 = require_metrics_api();
    Object.defineProperty(exports, "metrics", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return metrics_api_1.metrics;
    }, "get") });
    var propagation_api_1 = require_propagation_api();
    Object.defineProperty(exports, "propagation", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return propagation_api_1.propagation;
    }, "get") });
    var trace_api_1 = require_trace_api();
    Object.defineProperty(exports, "trace", { enumerable: true, get: /* @__PURE__ */ __name(function() {
      return trace_api_1.trace;
    }, "get") });
    exports.default = {
      context: context_api_1.context,
      diag: diag_api_1.diag,
      metrics: metrics_api_1.metrics,
      propagation: propagation_api_1.propagation,
      trace: trace_api_1.trace
    };
  }
});

// ../../node_modules/@sentry/conventions/dist/attributes.mjs
var Q = "angular.version";
var qi = "cache.hit";
var Li = "cache.key";
var Mi = "cache.operation";
var zi = "client.address";
var Wi = "client.port";
var ji = "cloudflare.d1.duration";
var Hi = "cloudflare.d1.rows_read";
var Qi = "cloudflare.d1.rows_written";
var Ji = "cloudflare.durable_object.query.bindings";
var $i = "cloudflare.r2.bucket";
var ea = "cloudflare.r2.operation";
var ta = "cloudflare.r2.request.delimiter";
var ia = "cloudflare.r2.request.key";
var aa = "cloudflare.r2.request.part_number";
var sa = "cloudflare.r2.request.prefix";
var ma = "cloud.provider";
var Ta = "code.function.name";
var Ca = "culture.locale";
var qa = "culture.timezone";
var Pa = "db.collection.name";
var Ya = "db.operation.batch.size";
var za = "db.operation.name";
var ja = "db.query.summary";
var Fa = "db.query.text";
var Xa = "db.response.returned_rows";
var as = "db.system.name";
var ar = "faas.cron";
var fr = "faas.time";
var kr = "faas.trigger";
var Jr = "gen_ai.conversation.id";
var sn = "gen_ai.embeddings.input";
var nn = "gen_ai.input.messages";
var un = "gen_ai.operation.name";
var bn = "gen_ai.output.messages";
var fn = "gen_ai.provider.name";
var Sn = "gen_ai.request.frequency_penalty";
var Tn = "gen_ai.request.max_tokens";
var In = "gen_ai.request.model";
var On = "gen_ai.request.presence_penalty";
var Nn = "gen_ai.request.temperature";
var Cn = "gen_ai.request.top_k";
var qn = "gen_ai.request.top_p";
var Dn = "gen_ai.response.finish_reasons";
var Ln = "gen_ai.response.id";
var Mn = "gen_ai.response.model";
var Gn = "gen_ai.response.streaming";
var Bn = "gen_ai.response.text";
var Yn = "gen_ai.response.time_to_first_chunk";
var Vn = "gen_ai.response.tool_calls";
var jn = "gen_ai.system_instructions";
var so = "gen_ai.usage.cache_creation.input_tokens";
var no = "gen_ai.usage.cache_read.input_tokens";
var po = "gen_ai.usage.input_tokens";
var mo = "gen_ai.usage.output_tokens";
var yo = "gen_ai.usage.reasoning.output_tokens";
var _o = "gen_ai.usage.total_tokens";
var il = "http.request.body.data";
var sl = "http.request.body.size";
var gl = "http.request.method";
var wl = "http.response.body.size";
var Ml = "http.response.status_code";
var Bl = "http.route";
var Oc = "messaging.batch.message_count";
var id = "messaging.destination.name";
var od = "messaging.message.body.size";
var md = "messaging.message.retry.count";
var yd = "messaging.operation.name";
var _d = "messaging.operation.type";
var Sd = "messaging.system";
var zd = "network.protocol.name";
var Kd = "network.protocol.version";
var tm = "react.version";
var Gm = "sentry.description";
var ub = "sentry.environment";
var _b = "sentry.exclusive_time";
var Ib = "sentry.is_localhost";
var Ab = "sentry.kind";
var wb = "sentry.link.type";
var Vb = "sentry.op";
var Wb = "sentry.origin";
var Jb = "sentry.profiler_id";
var Xb = "sentry.profile_id";
var eg = "sentry.release";
var og = "sentry.sdk.integrations";
var lg = "sentry.sdk.name";
var pg = "sentry.sdk.version";
var cg = "sentry.segment.id";
var ug = "sentry.segment.name";
var mg = "sentry.segment.name.source";
var kg = "sentry.status.message";
var wg = "sentry.trace_lifecycle";
var zg = "server.address";
var Wg = "server.port";
var ey = "state.type";
var Wy = "url.domain";
var jy = "url.fragment";
var Fy = "url.full";
var Hy = "url.path";
var $y = "url.port";
var e_ = "url.query";
var i_ = "url.scheme";
var a_ = "url.template";
var s_ = "user_agent.original";
var r_ = "user.email";
var m_ = "user.id";
var b_ = "user.ip_address";
var g_ = "user.name";

// ../../node_modules/@sentry/core/build/esm/chunks/cacheOrigin.js
var DEBUG_BUILD = typeof __SENTRY_DEBUG__ === "undefined" || __SENTRY_DEBUG__;
var GLOBAL_OBJ = globalThis;
var SDK_VERSION = "11.29.0";
function getMainCarrier() {
  getSentryCarrier(GLOBAL_OBJ);
  return GLOBAL_OBJ;
}
__name(getMainCarrier, "getMainCarrier");
function getSentryCarrier(carrier) {
  const __SENTRY__ = carrier.__SENTRY__ = carrier.__SENTRY__ || {};
  __SENTRY__.version = __SENTRY__.version || "11.29.0";
  return __SENTRY__[SDK_VERSION] = __SENTRY__["11.29.0"] || {};
}
__name(getSentryCarrier, "getSentryCarrier");
function getGlobalSingleton(name, creator, obj = GLOBAL_OBJ) {
  const __SENTRY__ = obj.__SENTRY__ = obj.__SENTRY__ || {};
  const carrier = __SENTRY__[SDK_VERSION] = __SENTRY__["11.29.0"] || {};
  return carrier[name] || (carrier[name] = creator());
}
__name(getGlobalSingleton, "getGlobalSingleton");
var CONSOLE_LEVELS = [
  "debug",
  "info",
  "warn",
  "error",
  "log",
  "assert",
  "trace"
];
var PREFIX = "Sentry Logger ";
var originalConsoleMethods = {};
function consoleSandbox(callback) {
  if (!("console" in GLOBAL_OBJ)) return callback();
  const console2 = GLOBAL_OBJ.console;
  const wrappedFuncs = {};
  const wrappedLevels = Object.keys(originalConsoleMethods);
  wrappedLevels.forEach((level) => {
    const originalConsoleMethod = originalConsoleMethods[level];
    wrappedFuncs[level] = console2[level];
    console2[level] = originalConsoleMethod;
  });
  try {
    return callback();
  } finally {
    wrappedLevels.forEach((level) => {
      console2[level] = wrappedFuncs[level];
    });
  }
}
__name(consoleSandbox, "consoleSandbox");
function enable() {
  _getLoggerSettings().enabled = true;
}
__name(enable, "enable");
function disable() {
  _getLoggerSettings().enabled = false;
}
__name(disable, "disable");
function isEnabled$1() {
  return _getLoggerSettings().enabled;
}
__name(isEnabled$1, "isEnabled$1");
function log(...args) {
  _maybeLog("log", ...args);
}
__name(log, "log");
function warn(...args) {
  _maybeLog("warn", ...args);
}
__name(warn, "warn");
function error(...args) {
  _maybeLog("error", ...args);
}
__name(error, "error");
function _maybeLog(level, ...args) {
  if (!DEBUG_BUILD) return;
  if (isEnabled$1()) consoleSandbox(() => {
    GLOBAL_OBJ.console[level](`${PREFIX}[${level}]:`, ...args);
  });
}
__name(_maybeLog, "_maybeLog");
function _getLoggerSettings() {
  if (!DEBUG_BUILD) return { enabled: false };
  return getGlobalSingleton("loggerSettings", () => ({ enabled: false }));
}
__name(_getLoggerSettings, "_getLoggerSettings");
var debug = {
  /** Enable logging. */
  enable,
  /** Disable logging. */
  disable,
  /** Check if logging is enabled. */
  isEnabled: isEnabled$1,
  /** Log a message. */
  log,
  /** Log a warning. */
  warn,
  /** Log an error. */
  error
};
var WEBPACK_ERROR_REGEXP = /\(error: (.*)\)/;
var STRIP_FRAME_REGEXP = /captureMessage|captureException/;
function createStackParser(...parsers) {
  const sortedParsers = parsers.sort((a, b2) => a[0] - b2[0]).map((p2) => p2[1]);
  return (stack, skipFirstLines = 0, framesToPop = 0) => {
    const frames = [];
    const lines = stack.split("\n");
    for (let i = skipFirstLines; i < lines.length; i++) {
      let line = lines[i];
      if (line.length > 1024) line = line.slice(0, 1024);
      const cleanedLine = WEBPACK_ERROR_REGEXP.test(line) ? line.replace(WEBPACK_ERROR_REGEXP, "$1") : line;
      if (cleanedLine.includes("Error: ")) continue;
      for (const parser of sortedParsers) {
        const frame = parser(cleanedLine);
        if (frame) {
          frames.push(frame);
          break;
        }
      }
      if (frames.length >= 50 + framesToPop) break;
    }
    return stripSentryFramesAndReverse(frames.slice(framesToPop));
  };
}
__name(createStackParser, "createStackParser");
function stackParserFromStackParserOptions(stackParser) {
  if (Array.isArray(stackParser)) return createStackParser(...stackParser);
  return stackParser;
}
__name(stackParserFromStackParserOptions, "stackParserFromStackParserOptions");
function stripSentryFramesAndReverse(stack) {
  if (!stack.length) return [];
  const localStack = Array.from(stack);
  if (/sentryWrapped/.test(getLastStackFrame(localStack).function || "")) localStack.pop();
  localStack.reverse();
  if (STRIP_FRAME_REGEXP.test(getLastStackFrame(localStack).function || "")) {
    localStack.pop();
    if (STRIP_FRAME_REGEXP.test(getLastStackFrame(localStack).function || "")) localStack.pop();
  }
  return localStack.slice(0, 50).map((frame) => ({
    ...frame,
    filename: frame.filename || getLastStackFrame(localStack).filename,
    function: frame.function || "?"
  }));
}
__name(stripSentryFramesAndReverse, "stripSentryFramesAndReverse");
function getLastStackFrame(arr) {
  return arr[arr.length - 1] || {};
}
__name(getLastStackFrame, "getLastStackFrame");
var defaultFunctionName = "<anonymous>";
function getFunctionName(fn2) {
  try {
    if (!fn2 || typeof fn2 !== "function") return defaultFunctionName;
    return fn2.name || defaultFunctionName;
  } catch {
    return defaultFunctionName;
  }
}
__name(getFunctionName, "getFunctionName");
function getFramesFromEvent(event) {
  const exception = event.exception;
  if (exception) {
    const frames = [];
    try {
      exception.values.forEach((value) => {
        if (value.stacktrace.frames) frames.push(...value.stacktrace.frames);
      });
      return frames;
    } catch {
      return;
    }
  }
}
__name(getFramesFromEvent, "getFramesFromEvent");
function normalizeStackTracePath(path) {
  let filename = path?.startsWith("file://") ? path.slice(7) : path;
  if (filename?.match(/\/[A-Z]:/)) filename = filename.slice(1);
  return filename;
}
__name(normalizeStackTracePath, "normalizeStackTracePath");
var handlers = {};
var instrumented = {};
function addHandler(type, handler) {
  handlers[type] = handlers[type] || [];
  handlers[type].push(handler);
  return () => {
    const typeHandlers = handlers[type];
    if (typeHandlers) {
      const index = typeHandlers.indexOf(handler);
      if (index !== -1) typeHandlers.splice(index, 1);
    }
  };
}
__name(addHandler, "addHandler");
function maybeInstrument(type, instrumentFn) {
  if (!instrumented[type]) {
    instrumented[type] = true;
    try {
      instrumentFn();
    } catch (e) {
      DEBUG_BUILD && debug.error(`Error while instrumenting ${type}`, e);
    }
  }
}
__name(maybeInstrument, "maybeInstrument");
function triggerHandlers(type, data) {
  const typeHandlers = type && handlers[type];
  if (!typeHandlers) return;
  for (const handler of typeHandlers) try {
    handler(data);
  } catch (e) {
    DEBUG_BUILD && debug.error(`Error while triggering instrumentation handler.
Type: ${type}
Name: ${getFunctionName(handler)}
Error:`, e);
  }
}
__name(triggerHandlers, "triggerHandlers");
var objectToString = Object.prototype.toString;
function isError(wat) {
  switch (objectToString.call(wat)) {
    case "[object Error]":
    case "[object Exception]":
    case "[object DOMException]":
    case "[object WebAssembly.Exception]":
      return true;
    default:
      return isInstanceOf(wat, Error);
  }
}
__name(isError, "isError");
function isBuiltin(wat, className) {
  return objectToString.call(wat) === `[object ${className}]`;
}
__name(isBuiltin, "isBuiltin");
function isErrorEvent(wat) {
  return isBuiltin(wat, "ErrorEvent");
}
__name(isErrorEvent, "isErrorEvent");
function isString(wat) {
  return isBuiltin(wat, "String");
}
__name(isString, "isString");
function isParameterizedString(wat) {
  return typeof wat === "object" && wat !== null && "__sentry_template_string__" in wat && "__sentry_template_values__" in wat;
}
__name(isParameterizedString, "isParameterizedString");
function isPrimitive(wat) {
  return wat === null || isParameterizedString(wat) || typeof wat !== "object" && typeof wat !== "function";
}
__name(isPrimitive, "isPrimitive");
function isPlainObject(wat) {
  return isBuiltin(wat, "Object");
}
__name(isPlainObject, "isPlainObject");
function isObjectLike(wat) {
  return typeof wat === "object" && wat !== null;
}
__name(isObjectLike, "isObjectLike");
function isEvent(wat) {
  return typeof Event !== "undefined" && isInstanceOf(wat, Event);
}
__name(isEvent, "isEvent");
function isRegExp(wat) {
  return isBuiltin(wat, "RegExp");
}
__name(isRegExp, "isRegExp");
function isThenable(wat) {
  return Boolean(wat?.then && typeof wat.then === "function");
}
__name(isThenable, "isThenable");
function isInstanceOf(wat, base) {
  try {
    return wat instanceof base;
  } catch {
    return false;
  }
}
__name(isInstanceOf, "isInstanceOf");
function isRequest(request) {
  return typeof Request !== "undefined" && isInstanceOf(request, Request);
}
__name(isRequest, "isRequest");
function fill(source, name, replacementFactory) {
  if (!(name in source)) return;
  const original = source[name];
  if (typeof original !== "function") return;
  const wrapped = replacementFactory(original);
  if (typeof wrapped === "function") markFunctionWrapped(wrapped, original);
  try {
    source[name] = wrapped;
  } catch {
    DEBUG_BUILD && debug.log(`Failed to replace method "${String(name)}" in object`, source);
  }
}
__name(fill, "fill");
function addNonEnumerableProperty(obj, name, value) {
  try {
    Object.defineProperty(obj, name, {
      value,
      writable: true,
      configurable: true
    });
  } catch {
    DEBUG_BUILD && debug.log(`Failed to add non-enumerable property "${String(name)}" to object`, obj);
  }
}
__name(addNonEnumerableProperty, "addNonEnumerableProperty");
function markFunctionWrapped(wrapped, original) {
  try {
    wrapped.prototype = original.prototype = original.prototype || {};
    addNonEnumerableProperty(wrapped, "__sentry_original__", original);
  } catch {
  }
}
__name(markFunctionWrapped, "markFunctionWrapped");
function getOriginalFunction(func) {
  return func.__sentry_original__;
}
__name(getOriginalFunction, "getOriginalFunction");
function convertToPlainObject(value) {
  if (isError(value)) return {
    message: value.message,
    name: value.name,
    stack: value.stack,
    ...getOwnProperties(value)
  };
  if (isEvent(value)) {
    const { type, target, currentTarget, detail } = value;
    return {
      type,
      target,
      currentTarget,
      ...detail ? { detail } : {},
      ...getOwnProperties(value)
    };
  }
  return value;
}
__name(convertToPlainObject, "convertToPlainObject");
function getOwnProperties(obj) {
  if (isObjectLike(obj)) return Object.fromEntries(Object.entries(obj));
  return {};
}
__name(getOwnProperties, "getOwnProperties");
function extractExceptionKeysForMessage(exception) {
  const keys = Object.keys(convertToPlainObject(exception));
  keys.sort();
  return !keys[0] ? "[object has no keys]" : keys.join(", ");
}
__name(extractExceptionKeysForMessage, "extractExceptionKeysForMessage");
var RESOLVED_RUNNER;
function withRandomSafeContext(cb) {
  if (RESOLVED_RUNNER !== void 0) return RESOLVED_RUNNER ? RESOLVED_RUNNER(cb) : cb();
  const sym = /* @__PURE__ */ Symbol.for("__SENTRY_SAFE_RANDOM_ID_WRAPPER__");
  const globalWithSymbol = GLOBAL_OBJ;
  if (sym in globalWithSymbol && typeof globalWithSymbol[sym] === "function") {
    RESOLVED_RUNNER = globalWithSymbol[sym];
    return RESOLVED_RUNNER(cb);
  }
  RESOLVED_RUNNER = null;
  return cb();
}
__name(withRandomSafeContext, "withRandomSafeContext");
function safeMathRandom() {
  return withRandomSafeContext(() => Math.random());
}
__name(safeMathRandom, "safeMathRandom");
function safeDateNow() {
  return withRandomSafeContext(() => Date.now());
}
__name(safeDateNow, "safeDateNow");
var SENTRY_SKIP_NORMALIZATION = /* @__PURE__ */ Symbol.for("sentry.skipNormalization");
var SENTRY_OVERRIDE_NORMALIZATION_DEPTH = /* @__PURE__ */ Symbol.for("sentry.overrideNormalizationDepth");
function hasSkipNormalizationHint(value) {
  return Boolean(value[SENTRY_SKIP_NORMALIZATION]);
}
__name(hasSkipNormalizationHint, "hasSkipNormalizationHint");
function getNormalizationDepthOverrideHint(value) {
  const v = value[SENTRY_OVERRIDE_NORMALIZATION_DEPTH];
  return typeof v === "number" ? v : void 0;
}
__name(getNormalizationDepthOverrideHint, "getNormalizationDepthOverrideHint");
var stringifier;
function normalize(input, depth = 100, maxProperties = Infinity) {
  try {
    return visit("", input, depth, maxProperties);
  } catch (err) {
    return { ERROR: `**non-serializable** (${stringifyCaughtValue(err)})` };
  }
}
__name(normalize, "normalize");
function stringifyCaughtValue(err) {
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
__name(stringifyCaughtValue, "stringifyCaughtValue");
function normalizeToSize(object, depth = 3, maxSize = 102400) {
  const normalized = normalize(object, depth);
  if (jsonSize(normalized) > maxSize) return normalizeToSize(object, depth - 1, maxSize);
  return normalized;
}
__name(normalizeToSize, "normalizeToSize");
function visit(key, value, depth = Infinity, maxProperties = Infinity, memo = memoBuilder()) {
  const [memoize, unmemoize] = memo;
  if (value == null || ["boolean", "string"].includes(typeof value) || typeof value === "number" && Number.isFinite(value)) return value;
  const stringified = stringifyValue(key, value);
  if (!stringified.startsWith("[object ")) return stringified;
  if (hasSkipNormalizationHint(value)) return value;
  const overrideDepth = getNormalizationDepthOverrideHint(value);
  const remainingDepth = overrideDepth !== void 0 ? overrideDepth : depth;
  if (remainingDepth === 0) return stringified.replace("object ", "");
  if (memoize(value)) return "[Circular ~]";
  const valueWithToJSON = value;
  if (valueWithToJSON && typeof valueWithToJSON.toJSON === "function") try {
    return visit("", valueWithToJSON.toJSON(), remainingDepth - 1, maxProperties, memo);
  } catch {
  }
  const normalized = Array.isArray(value) ? [] : {};
  let numAdded = 0;
  const visitable = convertToPlainObject(value);
  for (const visitKey in visitable) {
    if (!Object.prototype.hasOwnProperty.call(visitable, visitKey)) continue;
    if (numAdded >= maxProperties) {
      normalized[visitKey] = "[MaxProperties ~]";
      break;
    }
    normalized[visitKey] = visit(visitKey, visitable[visitKey], remainingDepth - 1, maxProperties, memo);
    numAdded++;
  }
  unmemoize(value);
  return normalized;
}
__name(visit, "visit");
function stringifyValue(key, value) {
  try {
    if (stringifier) {
      const stringified = stringifier(value);
      if (stringified) return stringified;
    }
    if (typeof global !== "undefined" && value === global) return "[Global]";
    if (typeof value === "number" && !Number.isFinite(value)) return `[${value}]`;
    if (typeof value === "function") return `[Function: ${getFunctionName(value)}]`;
    if (typeof value === "symbol") return `[${String(value)}]`;
    if (typeof value === "bigint") return `[BigInt: ${String(value)}]`;
    return `[object ${getConstructorName(value)}]`;
  } catch (err) {
    return `**non-serializable** (${stringifyCaughtValue(err)})`;
  }
}
__name(stringifyValue, "stringifyValue");
function getConstructorName(value) {
  const prototype = Object.getPrototypeOf(value);
  return prototype?.constructor ? prototype.constructor.name : "null prototype";
}
__name(getConstructorName, "getConstructorName");
function utf8Length(value) {
  return ~-encodeURI(value).split(/%..|./).length;
}
__name(utf8Length, "utf8Length");
function jsonSize(value) {
  return utf8Length(JSON.stringify(value));
}
__name(jsonSize, "jsonSize");
function memoBuilder() {
  const inner = /* @__PURE__ */ new WeakSet();
  function memoize(obj) {
    if (inner.has(obj)) return true;
    inner.add(obj);
    return false;
  }
  __name(memoize, "memoize");
  function unmemoize(obj) {
    inner.delete(obj);
  }
  __name(unmemoize, "unmemoize");
  return [memoize, unmemoize];
}
__name(memoBuilder, "memoBuilder");
function escapeStringForRegex(regexString) {
  return regexString.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&").replace(/-/g, "\\x2d");
}
__name(escapeStringForRegex, "escapeStringForRegex");
function stringify(value, fallback = "[unserializable]") {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return typeof fallback === "function" ? fallback(value) : fallback;
  }
}
__name(stringify, "stringify");
function truncate(str, max = 0) {
  if (typeof str !== "string" || max === 0) return str;
  return str.length <= max ? str : `${str.slice(0, max)}...`;
}
__name(truncate, "truncate");
function safeJoin(input, delimiter) {
  if (!Array.isArray(input)) return "";
  const output = [];
  for (let i = 0; i < input.length; i++) {
    const value = input[i];
    if (isPrimitive(value)) output.push(String(value));
    else if (value instanceof Error) output.push(value.message ? `${value.name}: ${value.message}` : value.name);
    else output.push(stringifyValue(void 0, value));
  }
  return output.join(delimiter);
}
__name(safeJoin, "safeJoin");
function isMatchingPattern(value, pattern, requireExactStringMatch = false) {
  if (!isString(value)) return false;
  if (isRegExp(pattern)) return pattern.test(value);
  if (isString(pattern)) return requireExactStringMatch ? value === pattern : value.includes(pattern);
  if (typeof pattern === "function") return pattern(value);
  return false;
}
__name(isMatchingPattern, "isMatchingPattern");
function stringMatchesSomePattern(testString, patterns = [], requireExactStringMatch = false) {
  for (const pattern of patterns) if (isMatchingPattern(testString, pattern, requireExactStringMatch)) return true;
  return false;
}
__name(stringMatchesSomePattern, "stringMatchesSomePattern");
function getCrypto() {
  const gbl = GLOBAL_OBJ;
  return gbl.crypto || gbl.msCrypto;
}
__name(getCrypto, "getCrypto");
var emptyUuid;
function getRandomByte() {
  return safeMathRandom() * 16;
}
__name(getRandomByte, "getRandomByte");
function uuid4(crypto2 = getCrypto()) {
  try {
    if (crypto2?.randomUUID) return withRandomSafeContext(() => crypto2.randomUUID()).replace(/-/g, "");
  } catch {
  }
  if (!emptyUuid) emptyUuid = "10000000100040008000100000000000";
  return emptyUuid.replace(/[018]/g, (c) => (c ^ (getRandomByte() & 15) >> c / 4).toString(16));
}
__name(uuid4, "uuid4");
function getFirstException(event) {
  return event.exception?.values?.[0];
}
__name(getFirstException, "getFirstException");
function getEventDescription(event) {
  const { message: message2, event_id: eventId } = event;
  if (message2) return message2;
  const firstException = getFirstException(event);
  if (firstException) {
    if (firstException.type && firstException.value) return `${firstException.type}: ${firstException.value}`;
    return firstException.type || firstException.value || eventId || "<unknown>";
  }
  return eventId || "<unknown>";
}
__name(getEventDescription, "getEventDescription");
function addExceptionTypeValue(event, value, type) {
  const exception = event.exception = event.exception || {};
  const values = exception.values = exception.values || [];
  const firstException = values[0] = values[0] || {};
  if (!firstException.value) firstException.value = value || "";
  if (!firstException.type) firstException.type = type || "Error";
}
__name(addExceptionTypeValue, "addExceptionTypeValue");
function addExceptionMechanism(event, newMechanism) {
  const firstException = getFirstException(event);
  if (!firstException) return;
  applyExceptionMechanism(firstException, newMechanism);
}
__name(addExceptionMechanism, "addExceptionMechanism");
function addExceptionMechanismToCapturedException(event, newMechanism) {
  const exceptions = event.exception?.values;
  const capturedException = exceptions?.find((exception) => exception.mechanism?.exception_id === 0) ?? exceptions?.[0];
  if (!capturedException) return;
  applyExceptionMechanism(capturedException, newMechanism);
}
__name(addExceptionMechanismToCapturedException, "addExceptionMechanismToCapturedException");
function applyExceptionMechanism(exception, newMechanism) {
  const defaultMechanism = {
    type: "generic",
    handled: true
  };
  const currentMechanism = exception.mechanism;
  exception.mechanism = {
    ...defaultMechanism,
    ...currentMechanism,
    ...newMechanism
  };
  if (newMechanism && "data" in newMechanism) exception.mechanism.data = {
    ...currentMechanism?.data,
    ...newMechanism.data
  };
}
__name(applyExceptionMechanism, "applyExceptionMechanism");
function checkOrSetAlreadyCaught(exception) {
  if (isAlreadyCaptured(exception)) return true;
  try {
    addNonEnumerableProperty(exception, "__sentry_captured__", true);
  } catch {
  }
  return false;
}
__name(checkOrSetAlreadyCaught, "checkOrSetAlreadyCaught");
function isAlreadyCaptured(exception) {
  try {
    return exception.__sentry_captured__;
  } catch {
  }
}
__name(isAlreadyCaptured, "isAlreadyCaptured");
var ONE_SECOND_IN_MS = 1e3;
var CLOCK_DRIFT_THRESHOLD_MS = 1e3;
var MAX_TIME_ORIGIN_SEGMENTS = 100;
function dateTimestampInSeconds() {
  return safeDateNow() / ONE_SECOND_IN_MS;
}
__name(dateTimestampInSeconds, "dateTimestampInSeconds");
var _timeOriginSegments = [];
function createUnixTimestampInSecondsFunc() {
  const { performance } = GLOBAL_OBJ;
  if (!performance?.now || !performance.timeOrigin) {
    if (performance?.now) _timeOriginSegments = [{
      from: 0,
      origin: safeDateNow() - withRandomSafeContext(() => performance.now())
    }];
    return dateTimestampInSeconds;
  }
  let correctedTimeOrigin = performance.timeOrigin;
  _timeOriginSegments = [{
    from: 0,
    origin: correctedTimeOrigin
  }];
  let isFirstCall = true;
  let lastCheckedPerformanceNow = 0;
  return () => {
    return withRandomSafeContext(() => {
      const performanceNow = performance.now();
      const dateNow = Date.now();
      if (Math.abs(correctedTimeOrigin + performanceNow - dateNow) > CLOCK_DRIFT_THRESHOLD_MS) {
        correctedTimeOrigin = dateNow - performanceNow;
        if (isFirstCall) _timeOriginSegments = [{
          from: 0,
          origin: correctedTimeOrigin
        }];
        else {
          _timeOriginSegments.push({
            from: lastCheckedPerformanceNow,
            origin: correctedTimeOrigin
          });
          if (_timeOriginSegments.length > MAX_TIME_ORIGIN_SEGMENTS) _timeOriginSegments.splice(1, 1);
        }
      }
      isFirstCall = false;
      lastCheckedPerformanceNow = performanceNow;
      return (correctedTimeOrigin + performanceNow) / ONE_SECOND_IN_MS;
    });
  };
}
__name(createUnixTimestampInSecondsFunc, "createUnixTimestampInSecondsFunc");
function safePerformanceNow() {
  const { performance } = GLOBAL_OBJ;
  return performance?.now ? withRandomSafeContext(() => performance.now()) : void 0;
}
__name(safePerformanceNow, "safePerformanceNow");
var _cachedTimestampInSecondsFn;
var _checkedForDriftInThisTask = false;
function performanceTimeToSeconds(monotonicTimeInMs, entryStartTimeInMs = monotonicTimeInMs) {
  const origin = browserPerformanceTimeOrigin(entryStartTimeInMs);
  return origin == null ? void 0 : (origin + monotonicTimeInMs) / ONE_SECOND_IN_MS;
}
__name(performanceTimeToSeconds, "performanceTimeToSeconds");
function timestampInSeconds() {
  return (_cachedTimestampInSecondsFn ?? (_cachedTimestampInSecondsFn = createUnixTimestampInSecondsFunc()))();
}
__name(timestampInSeconds, "timestampInSeconds");
function browserPerformanceTimeOrigin(monotonicTimeInMs = 0) {
  if (!_checkedForDriftInThisTask) {
    _checkedForDriftInThisTask = true;
    Promise.resolve().then(() => {
      _checkedForDriftInThisTask = false;
    });
    timestampInSeconds();
  }
  let segment;
  for (const candidate of _timeOriginSegments) {
    if (segment && candidate.from > monotonicTimeInMs) break;
    segment = candidate;
  }
  return segment?.origin;
}
__name(browserPerformanceTimeOrigin, "browserPerformanceTimeOrigin");
function updateSession(session, context2 = {}) {
  if (context2.user) {
    if (!session.ipAddress && context2.user.ip_address) session.ipAddress = context2.user.ip_address;
    if (!session.did && !context2.did) session.did = context2.user.id || context2.user.email || context2.user.username;
  }
  session.timestamp = context2.timestamp || timestampInSeconds();
  if (context2.abnormal_mechanism) session.abnormal_mechanism = context2.abnormal_mechanism;
  if (context2.ignoreDuration) session.ignoreDuration = context2.ignoreDuration;
  if (context2.sid) session.sid = context2.sid.length === 32 ? context2.sid : uuid4();
  if (context2.init !== void 0) session.init = context2.init;
  if (!session.did && context2.did) session.did = `${context2.did}`;
  if (typeof context2.started === "number") session.started = context2.started;
  if (session.ignoreDuration) session.duration = void 0;
  else if (typeof context2.duration === "number") session.duration = context2.duration;
  else {
    const duration = session.timestamp - session.started;
    session.duration = duration >= 0 ? duration : 0;
  }
  if (context2.release) session.release = context2.release;
  if (context2.environment) session.environment = context2.environment;
  if (!session.ipAddress && context2.ipAddress) session.ipAddress = context2.ipAddress;
  if (!session.userAgent && context2.userAgent) session.userAgent = context2.userAgent;
  if (typeof context2.errors === "number") session.errors = context2.errors;
  if (context2.status) session.status = context2.status;
}
__name(updateSession, "updateSession");
function merge(initialObj, mergeObj, levels = 2) {
  if (!mergeObj || typeof mergeObj !== "object" || levels <= 0) return mergeObj;
  if (initialObj && Object.keys(mergeObj).length === 0) return initialObj;
  const output = { ...initialObj };
  for (const key in mergeObj) if (Object.prototype.hasOwnProperty.call(mergeObj, key)) output[key] = merge(output[key], mergeObj[key], levels - 1);
  return output;
}
__name(merge, "merge");
function generateTraceId() {
  return uuid4();
}
__name(generateTraceId, "generateTraceId");
function generateSpanId() {
  return uuid4().substring(16);
}
__name(generateSpanId, "generateSpanId");
var DEFAULT_MAX_BREADCRUMBS = 100;
var Scope = class Scope2 {
  static {
    __name(this, "Scope");
  }
  constructor() {
    this._notifyingListeners = false;
    this._scopeListeners = [];
    this._eventProcessors = [];
    this._breadcrumbs = [];
    this._attachments = [];
    this._user = {};
    this._tags = {};
    this._attributes = {};
    this._extra = {};
    this._contexts = {};
    this._sdkProcessingMetadata = {};
    addNonEnumerableProperty(this, "refs", {});
    this._propagationContext = {
      traceId: generateTraceId(),
      sampleRand: safeMathRandom()
    };
  }
  /**
  * Clone all data from this scope into a new scope.
  */
  clone() {
    const newScope = new Scope2();
    newScope._breadcrumbs = [...this._breadcrumbs];
    newScope._tags = { ...this._tags };
    newScope._attributes = { ...this._attributes };
    newScope._extra = { ...this._extra };
    newScope._contexts = { ...this._contexts };
    if (this._contexts.flags) newScope._contexts.flags = { values: [...this._contexts.flags.values] };
    newScope._user = this._user;
    newScope._level = this._level;
    newScope._session = this._session;
    newScope._transactionName = this._transactionName;
    newScope._fingerprint = this._fingerprint;
    newScope._eventProcessors = [...this._eventProcessors];
    newScope._attachments = [...this._attachments];
    newScope._sdkProcessingMetadata = { ...this._sdkProcessingMetadata };
    newScope._propagationContext = { ...this._propagationContext };
    newScope._client = this._client;
    newScope._lastEventId = this._lastEventId;
    newScope._conversationId = this._conversationId;
    newScope.refs = { ...this.refs };
    return newScope;
  }
  /**
  * Update the client assigned to this scope.
  * Note that not every scope will have a client assigned - isolation scopes & the global scope will generally not have a client,
  * as well as manually created scopes.
  */
  setClient(client) {
    this._client = client;
  }
  /**
  * Set the ID of the last captured error event.
  * This is generally only captured on the isolation scope.
  */
  setLastEventId(lastEventId2) {
    this._lastEventId = lastEventId2;
  }
  /**
  * Get the client assigned to this scope.
  */
  getClient() {
    return this._client;
  }
  /**
  * Get the ID of the last captured error event.
  * This is generally only available on the isolation scope.
  */
  lastEventId() {
    return this._lastEventId;
  }
  /**
  * @inheritDoc
  */
  addScopeListener(callback) {
    this._scopeListeners.push(callback);
  }
  /**
  * Add an event processor that will be called before an event is sent.
  */
  addEventProcessor(callback) {
    this._eventProcessors.push(callback);
    return this;
  }
  /**
  * Set the user for this scope.
  * Set to `null` to unset the user.
  */
  setUser(user) {
    this._user = user || {
      email: void 0,
      id: void 0,
      ip_address: void 0,
      username: void 0
    };
    if (this._session) updateSession(this._session, { user });
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Get the user from this scope.
  */
  getUser() {
    return this._user;
  }
  /**
  * Set the conversation ID for this scope.
  * Set to `null` to unset the conversation ID.
  */
  setConversationId(conversationId) {
    this._conversationId = conversationId || void 0;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Set an object that will be merged into existing tags on the scope,
  * and will be sent as tags data with the event.
  */
  setTags(tags) {
    this._tags = {
      ...this._tags,
      ...tags
    };
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Set a single tag that will be sent as tags data with the event.
  */
  setTag(key, value) {
    return this.setTags({ [key]: value });
  }
  /**
  * Sets attributes onto the scope.
  *
  * These attributes are applied to logs, metrics and streamed spans.
  *
  * Supported attribute value types are `string`, `number`, `boolean`, `string[]`, `number[]` and `boolean[]`.
  *
  * @param newAttributes - The attributes to set on the scope, as key-value pairs.
  *
  * @example
  * ```typescript
  * scope.setAttributes({
  *   is_admin: true,
  *   payment_selection: 'credit_card',
  *   render_duration: 150,
  * });
  * ```
  */
  setAttributes(newAttributes) {
    this._attributes = {
      ...this._attributes,
      ...newAttributes
    };
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Sets an attribute onto the scope.
  *
  * These attributes are applied to logs, metrics and streamed spans.
  *
  * Supported attribute value types are `string`, `number`, `boolean`, `string[]`, `number[]` and `boolean[]`.
  *
  * @param key - The attribute key.
  * @param value - The attribute value.
  *
  * @example
  * ```typescript
  * scope.setAttribute('is_admin', true);
  * scope.setAttribute('render_duration', 150);
  * ```
  */
  setAttribute(key, value) {
    return this.setAttributes({ [key]: value });
  }
  /**
  * Removes the attribute with the given key from the scope.
  *
  * @param key - The attribute key.
  *
  * @example
  * ```typescript
  * scope.removeAttribute('is_admin');
  * ```
  */
  removeAttribute(key) {
    if (key in this._attributes) {
      delete this._attributes[key];
      this._notifyScopeListeners();
    }
    return this;
  }
  /**
  * Set an object that will be merged into existing extra on the scope,
  * and will be sent as extra data with the event.
  */
  setExtras(extras) {
    this._extra = {
      ...this._extra,
      ...extras
    };
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Set a single key:value extra entry that will be sent as extra data with the event.
  */
  setExtra(key, extra) {
    this._extra = {
      ...this._extra,
      [key]: extra
    };
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Sets the fingerprint on the scope to send with the events.
  * @param {string[]} fingerprint Fingerprint to group events in Sentry.
  */
  setFingerprint(fingerprint) {
    this._fingerprint = fingerprint;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Sets the level on the scope for future events.
  */
  setLevel(level) {
    this._level = level;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Sets the transaction name on the scope so that the name of e.g. taken server route or
  * the page location is attached to future events.
  *
  * IMPORTANT: Calling this function does NOT change the name of the currently active
  * root span. If you want to change the name of the active root span, use
  * `Sentry.updateSpanName(rootSpan, 'new name')` instead.
  *
  * By default, the SDK updates the scope's transaction name automatically on sensible
  * occasions, such as a page navigation or when handling a new request on the server.
  */
  setTransactionName(name) {
    this._transactionName = name;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Sets context data with the given name.
  * Data passed as context will be normalized. You can also pass `null` to unset the context.
  * Note that context data will not be merged - calling `setContext` will overwrite an existing context with the same key.
  */
  setContext(key, context2) {
    if (context2 === null) delete this._contexts[key];
    else this._contexts[key] = context2;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Set the session for the scope.
  */
  setSession(session) {
    if (!session) delete this._session;
    else this._session = session;
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Get the session from the scope.
  */
  getSession() {
    return this._session;
  }
  /**
  * Updates the scope with provided data. Can work in three variations:
  * - plain object containing updatable attributes
  * - Scope instance that'll extract the attributes from
  * - callback function that'll receive the current scope as an argument and allow for modifications
  */
  update(captureContext) {
    if (!captureContext) return this;
    const scopeToMerge = typeof captureContext === "function" ? captureContext(this) : captureContext;
    const { tags, attributes, extra, user, contexts, level, fingerprint = [], propagationContext, conversationId } = (scopeToMerge instanceof Scope2 ? scopeToMerge.getScopeData() : isPlainObject(scopeToMerge) ? captureContext : void 0) || {};
    this._tags = {
      ...this._tags,
      ...tags
    };
    this._attributes = {
      ...this._attributes,
      ...attributes
    };
    this._extra = {
      ...this._extra,
      ...extra
    };
    this._contexts = {
      ...this._contexts,
      ...contexts
    };
    if (user && Object.keys(user).length) this._user = user;
    if (level) this._level = level;
    if (fingerprint.length) this._fingerprint = fingerprint;
    if (propagationContext) this._propagationContext = propagationContext;
    if (conversationId) this._conversationId = conversationId;
    return this;
  }
  /**
  * Adds a breadcrumb to the scope.
  * By default, the last 100 breadcrumbs are kept.
  */
  addBreadcrumb(breadcrumb, maxBreadcrumbs) {
    const maxCrumbs = typeof maxBreadcrumbs === "number" ? maxBreadcrumbs : DEFAULT_MAX_BREADCRUMBS;
    if (maxCrumbs <= 0) return this;
    const mergedBreadcrumb = {
      timestamp: dateTimestampInSeconds(),
      ...breadcrumb,
      message: breadcrumb.message ? truncate(breadcrumb.message, 2048) : breadcrumb.message
    };
    this._breadcrumbs.push(mergedBreadcrumb);
    if (this._breadcrumbs.length > maxCrumbs) this._breadcrumbs = this._breadcrumbs.slice(-maxCrumbs);
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Get the last breadcrumb of the scope.
  */
  getLastBreadcrumb() {
    return this._breadcrumbs[this._breadcrumbs.length - 1];
  }
  /**
  * Clear all breadcrumbs from the scope.
  */
  clearBreadcrumbs() {
    this._breadcrumbs = [];
    this._notifyScopeListeners();
    return this;
  }
  /**
  * Add an attachment to the scope.
  */
  addAttachment(attachment) {
    this._attachments.push(attachment);
    return this;
  }
  /**
  * Clear all attachments from the scope.
  */
  clearAttachments() {
    this._attachments = [];
    return this;
  }
  /**
  * Get the data of this scope, which should be applied to an event during processing.
  */
  getScopeData() {
    return {
      breadcrumbs: this._breadcrumbs,
      attachments: this._attachments,
      contexts: this._contexts,
      tags: this._tags,
      attributes: this._attributes,
      extra: this._extra,
      user: this._user,
      level: this._level,
      fingerprint: this._fingerprint || [],
      eventProcessors: this._eventProcessors,
      propagationContext: this._propagationContext,
      sdkProcessingMetadata: this._sdkProcessingMetadata,
      transactionName: this._transactionName,
      conversationId: this._conversationId
    };
  }
  /**
  * Add data which will be accessible during event processing but won't get sent to Sentry.
  */
  setSDKProcessingMetadata(newData) {
    this._sdkProcessingMetadata = merge(this._sdkProcessingMetadata, newData, 2);
    return this;
  }
  /**
  * Add propagation context to the scope, used for distributed tracing
  */
  setPropagationContext(context2) {
    this._propagationContext = context2;
    return this;
  }
  /**
  * Get propagation context from the scope, used for distributed tracing
  */
  getPropagationContext() {
    return this._propagationContext;
  }
  /**
  * Capture an exception for this scope.
  *
  * @returns {string} The id of the captured Sentry event.
  */
  captureException(exception, hint) {
    const eventId = hint?.event_id || uuid4();
    if (!this._client) {
      DEBUG_BUILD && debug.warn("No client configured on scope - will not capture exception!");
      return eventId;
    }
    const syntheticException = /* @__PURE__ */ new Error("Sentry syntheticException");
    this._client.captureException(exception, {
      originalException: exception,
      syntheticException,
      ...hint,
      event_id: eventId
    }, this);
    return eventId;
  }
  /**
  * Capture a message for this scope.
  *
  * @returns {string} The id of the captured message.
  */
  captureMessage(message2, level, hint) {
    const eventId = hint?.event_id || uuid4();
    if (!this._client) {
      DEBUG_BUILD && debug.warn("No client configured on scope - will not capture message!");
      return eventId;
    }
    const syntheticException = hint?.syntheticException ?? new Error(message2);
    this._client.captureMessage(message2, level, {
      originalException: message2,
      syntheticException,
      ...hint,
      event_id: eventId
    }, this);
    return eventId;
  }
  /**
  * Capture a Sentry event for this scope.
  *
  * @returns {string} The id of the captured event.
  */
  captureEvent(event, hint) {
    const eventId = event.event_id || hint?.event_id || uuid4();
    if (!this._client) {
      DEBUG_BUILD && debug.warn("No client configured on scope - will not capture event!");
      return eventId;
    }
    this._client.captureEvent(event, {
      ...hint,
      event_id: eventId
    }, this);
    return eventId;
  }
  /**
  * This will be called on every set call.
  */
  _notifyScopeListeners() {
    if (!this._notifyingListeners) {
      this._notifyingListeners = true;
      this._scopeListeners.forEach((callback) => {
        callback(this);
      });
      this._notifyingListeners = false;
    }
  }
};
function getDefaultCurrentScope() {
  return getGlobalSingleton("defaultCurrentScope", () => new Scope());
}
__name(getDefaultCurrentScope, "getDefaultCurrentScope");
function getDefaultIsolationScope() {
  return getGlobalSingleton("defaultIsolationScope", () => new Scope());
}
__name(getDefaultIsolationScope, "getDefaultIsolationScope");
var SUPPRESS_TRACING_KEY = "__SENTRY_SUPPRESS_TRACING__";
var isActualPromise = /* @__PURE__ */ __name((p2) => p2 instanceof Promise && !p2[kChainedCopy], "isActualPromise");
var kChainedCopy = /* @__PURE__ */ Symbol("chained PromiseLike");
var chainAndCopyPromiseLike = /* @__PURE__ */ __name((original, onSuccess, onError) => {
  const chained = original.then((value) => {
    onSuccess(value);
    return value;
  }, (err) => {
    onError(err);
    throw err;
  });
  return isActualPromise(chained) && isActualPromise(original) ? chained : copyProps(original, chained);
}, "chainAndCopyPromiseLike");
var copyProps = /* @__PURE__ */ __name((original, chained) => {
  if (!chained) return original;
  let mutated = false;
  for (const key in original) {
    if (key in chained) continue;
    mutated = true;
    const value = original[key];
    if (typeof value === "function") Object.defineProperty(chained, key, {
      value: /* @__PURE__ */ __name((...args) => value.apply(original, args), "value"),
      enumerable: true,
      configurable: true,
      writable: true
    });
    else chained[key] = value;
  }
  if (mutated) Object.assign(chained, { [kChainedCopy]: true });
  return chained;
}, "copyProps");
var AsyncContextStack = class {
  static {
    __name(this, "AsyncContextStack");
  }
  constructor(scope, isolationScope) {
    let assignedScope;
    if (!scope) assignedScope = new Scope();
    else assignedScope = scope;
    let assignedIsolationScope;
    if (!isolationScope) assignedIsolationScope = new Scope();
    else assignedIsolationScope = isolationScope;
    this._stack = [{ scope: assignedScope }];
    this._isolationScope = assignedIsolationScope;
  }
  /**
  * Fork a scope for the stack.
  */
  withScope(callback) {
    const scope = this._pushScope();
    let maybePromiseResult;
    try {
      maybePromiseResult = callback(scope);
    } catch (e) {
      this._popScope();
      throw e;
    }
    if (isThenable(maybePromiseResult)) return chainAndCopyPromiseLike(maybePromiseResult, () => this._popScope(), () => this._popScope());
    this._popScope();
    return maybePromiseResult;
  }
  /**
  * Get the client of the stack.
  */
  getClient() {
    return this.getStackTop().client;
  }
  /**
  * Returns the scope of the top stack.
  */
  getScope() {
    return this.getStackTop().scope;
  }
  /**
  * Get the isolation scope for the stack.
  */
  getIsolationScope() {
    return this._isolationScope;
  }
  /**
  * Returns the topmost scope layer in the order domain > local > process.
  */
  getStackTop() {
    return this._stack[this._stack.length - 1];
  }
  /**
  * Push a scope to the stack.
  */
  _pushScope() {
    const scope = this.getScope().clone();
    this._stack.push({
      client: this.getClient(),
      scope
    });
    return scope;
  }
  /**
  * Pop a scope from the stack.
  */
  _popScope() {
    if (this._stack.length <= 1) return false;
    return !!this._stack.pop();
  }
};
function getAsyncContextStack() {
  const sentry = getSentryCarrier(getMainCarrier());
  return sentry.stack = sentry.stack || new AsyncContextStack(getDefaultCurrentScope(), getDefaultIsolationScope());
}
__name(getAsyncContextStack, "getAsyncContextStack");
function withScope$1(callback) {
  return getAsyncContextStack().withScope(callback);
}
__name(withScope$1, "withScope$1");
function withSetScope(scope, callback) {
  const stack = getAsyncContextStack();
  return stack.withScope(() => {
    stack.getStackTop().scope = scope;
    return callback(scope);
  });
}
__name(withSetScope, "withSetScope");
function withIsolationScope$1(callback) {
  return getAsyncContextStack().withScope(() => {
    return callback(getAsyncContextStack().getIsolationScope());
  });
}
__name(withIsolationScope$1, "withIsolationScope$1");
function getStackAsyncContextStrategy() {
  return {
    suppressTracing: suppressTracingInStack,
    withIsolationScope: withIsolationScope$1,
    withScope: withScope$1,
    withSetScope,
    withSetIsolationScope: /* @__PURE__ */ __name((_isolationScope, callback) => {
      return withIsolationScope$1(callback);
    }, "withSetIsolationScope"),
    getCurrentScope: /* @__PURE__ */ __name(() => getAsyncContextStack().getScope(), "getCurrentScope"),
    getIsolationScope: /* @__PURE__ */ __name(() => getAsyncContextStack().getIsolationScope(), "getIsolationScope")
  };
}
__name(getStackAsyncContextStrategy, "getStackAsyncContextStrategy");
function suppressTracingInStack(callback) {
  return withScope$1((scope) => {
    scope.setSDKProcessingMetadata({ [SUPPRESS_TRACING_KEY]: true });
    const res = callback();
    scope.setSDKProcessingMetadata({ [SUPPRESS_TRACING_KEY]: void 0 });
    return res;
  });
}
__name(suppressTracingInStack, "suppressTracingInStack");
function setAsyncContextStrategy(strategy) {
  const sentry = getSentryCarrier(getMainCarrier());
  sentry.acs = strategy;
}
__name(setAsyncContextStrategy, "setAsyncContextStrategy");
function getAsyncContextStrategy(carrier) {
  const sentry = getSentryCarrier(carrier);
  if (sentry.acs) return sentry.acs;
  return getStackAsyncContextStrategy();
}
__name(getAsyncContextStrategy, "getAsyncContextStrategy");
function isAttributeObject(maybeObj) {
  return typeof maybeObj === "object" && maybeObj != null && !Array.isArray(maybeObj) && Object.keys(maybeObj).includes("value");
}
__name(isAttributeObject, "isAttributeObject");
function attributeValueToTypedAttributeValue(rawValue, useFallback) {
  const { value, unit } = isAttributeObject(rawValue) ? rawValue : {
    value: rawValue,
    unit: void 0
  };
  const attributeValue = getTypedAttributeValue(value);
  const checkedUnit = unit && typeof unit === "string" ? { unit } : {};
  if (attributeValue) return {
    ...attributeValue,
    ...checkedUnit
  };
  if (!useFallback || useFallback === "skip-undefined" && value === void 0) return;
  let stringValue = "";
  try {
    stringValue = JSON.stringify(value) ?? "";
  } catch {
  }
  return {
    value: stringValue,
    type: "string",
    ...checkedUnit
  };
}
__name(attributeValueToTypedAttributeValue, "attributeValueToTypedAttributeValue");
function serializeAttributes(attributes, fallback = false) {
  const serializedAttributes = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    const typedValue = attributeValueToTypedAttributeValue(value, fallback);
    if (typedValue) serializedAttributes[key] = typedValue;
  }
  return serializedAttributes;
}
__name(serializeAttributes, "serializeAttributes");
function estimateTypedAttributesSizeInBytes(attributes) {
  if (!attributes) return 0;
  let weight = 0;
  for (const [key, attr] of Object.entries(attributes)) {
    weight += key.length * 2;
    weight += attr.type.length * 2;
    weight += (attr.unit?.length ?? 0) * 2;
    const val = attr.value;
    if (Array.isArray(val)) weight += estimatePrimitiveSizeInBytes(val[0]) * val.length;
    else if (isPrimitive(val)) weight += estimatePrimitiveSizeInBytes(val);
    else weight += 100;
  }
  return weight;
}
__name(estimateTypedAttributesSizeInBytes, "estimateTypedAttributesSizeInBytes");
function estimatePrimitiveSizeInBytes(value) {
  if (typeof value === "string") return value.length * 2;
  else if (typeof value === "boolean") return 4;
  else if (typeof value === "number") return 8;
  return 0;
}
__name(estimatePrimitiveSizeInBytes, "estimatePrimitiveSizeInBytes");
function getTypedAttributeValue(value) {
  if (Array.isArray(value)) return {
    value,
    type: "array"
  };
  const primitiveType = typeof value === "string" ? "string" : typeof value === "boolean" ? "boolean" : typeof value === "number" && !Number.isNaN(value) ? Number.isInteger(value) ? "integer" : "double" : null;
  if (primitiveType) return {
    value,
    type: primitiveType
  };
}
__name(getTypedAttributeValue, "getTypedAttributeValue");
function getExternalPropagationContext() {
  return getSentryCarrier(getMainCarrier()).externalPropagationContextProvider?.();
}
__name(getExternalPropagationContext, "getExternalPropagationContext");
function hasExternalPropagationContext() {
  return getSentryCarrier(getMainCarrier()).externalPropagationContextProvider !== void 0;
}
__name(hasExternalPropagationContext, "hasExternalPropagationContext");
function getCurrentScope() {
  return getAsyncContextStrategy(getMainCarrier()).getCurrentScope();
}
__name(getCurrentScope, "getCurrentScope");
function getIsolationScope() {
  return getAsyncContextStrategy(getMainCarrier()).getIsolationScope();
}
__name(getIsolationScope, "getIsolationScope");
function getGlobalScope() {
  return getGlobalSingleton("globalScope", () => new Scope());
}
__name(getGlobalScope, "getGlobalScope");
function withScope(...rest) {
  const acs = getAsyncContextStrategy(getMainCarrier());
  if (rest.length === 2) {
    const [scope, callback] = rest;
    if (!scope) return acs.withScope(callback);
    return acs.withSetScope(scope, callback);
  }
  return acs.withScope(rest[0]);
}
__name(withScope, "withScope");
function withIsolationScope(...rest) {
  const acs = getAsyncContextStrategy(getMainCarrier());
  if (rest.length === 2) {
    const [isolationScope, callback] = rest;
    if (!isolationScope) return acs.withIsolationScope(callback);
    return acs.withSetIsolationScope(isolationScope, callback);
  }
  return acs.withIsolationScope(rest[0]);
}
__name(withIsolationScope, "withIsolationScope");
function getClient() {
  return getCurrentScope().getClient();
}
__name(getClient, "getClient");
function getTraceContextFromScope(scope) {
  const externalContext = getExternalPropagationContext();
  if (externalContext) return {
    trace_id: externalContext.traceId,
    span_id: externalContext.spanId
  };
  const { traceId, parentSpanId, propagationSpanId } = scope.getPropagationContext();
  const traceContext = {
    trace_id: traceId,
    span_id: propagationSpanId || generateSpanId()
  };
  if (parentSpanId) traceContext.parent_span_id = parentSpanId;
  return traceContext;
}
__name(getTraceContextFromScope, "getTraceContextFromScope");
var SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE = "sentry.sample_rate";
var SEMANTIC_ATTRIBUTE_SENTRY_MEASUREMENT_UNIT = "sentry.measurement_unit";
var SEMANTIC_ATTRIBUTE_SENTRY_MEASUREMENT_VALUE = "sentry.measurement_value";
var SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME = "sentry.custom_span_name";
var SPAN_STATUS_TYPES = [
  "ok",
  "deadline_exceeded",
  "unauthenticated",
  "permission_denied",
  "not_found",
  "resource_exhausted",
  "invalid_argument",
  "unimplemented",
  "unavailable",
  "internal_error",
  "unknown_error",
  "cancelled",
  "already_exists",
  "failed_precondition",
  "aborted",
  "out_of_range",
  "data_loss"
];
var SPAN_STATUS_ERROR = 2;
function isStatusErrorMessageValid(message2) {
  return message2 !== "ok" && SPAN_STATUS_TYPES.includes(message2);
}
__name(isStatusErrorMessageValid, "isStatusErrorMessageValid");
function getSpanStatusFromHttpCode(httpStatus) {
  if (httpStatus < 400 && httpStatus >= 100) return { code: 1 };
  if (httpStatus >= 400 && httpStatus < 500) switch (httpStatus) {
    case 401:
      return {
        code: 2,
        message: "unauthenticated"
      };
    case 403:
      return {
        code: 2,
        message: "permission_denied"
      };
    case 404:
      return {
        code: 2,
        message: "not_found"
      };
    case 409:
      return {
        code: 2,
        message: "already_exists"
      };
    case 413:
      return {
        code: 2,
        message: "failed_precondition"
      };
    case 429:
      return {
        code: 2,
        message: "resource_exhausted"
      };
    case 499:
      return {
        code: 2,
        message: "cancelled"
      };
    default:
      return {
        code: 2,
        message: "invalid_argument"
      };
  }
  if (httpStatus >= 500 && httpStatus < 600) switch (httpStatus) {
    case 501:
      return {
        code: 2,
        message: "unimplemented"
      };
    case 503:
      return {
        code: 2,
        message: "unavailable"
      };
    case 504:
      return {
        code: 2,
        message: "deadline_exceeded"
      };
    default:
      return {
        code: 2,
        message: "internal_error"
      };
  }
  return {
    code: 2,
    message: "internal_error"
  };
}
__name(getSpanStatusFromHttpCode, "getSpanStatusFromHttpCode");
function setHttpStatus(span, httpStatus) {
  span.setAttribute(Ml, httpStatus);
  const spanStatus = getSpanStatusFromHttpCode(httpStatus);
  if (spanStatus.message !== "unknown_error") span.setStatus(spanStatus);
}
__name(setHttpStatus, "setHttpStatus");
function makeWeakRef(value) {
  try {
    const WeakRefImpl = GLOBAL_OBJ.WeakRef;
    if (typeof WeakRefImpl === "function") return new WeakRefImpl(value);
  } catch {
  }
  return value;
}
__name(makeWeakRef, "makeWeakRef");
function derefWeakRef(ref) {
  if (!ref) return;
  if (typeof ref === "object" && "deref" in ref && typeof ref.deref === "function") try {
    return ref.deref();
  } catch {
    return;
  }
  return ref;
}
__name(derefWeakRef, "derefWeakRef");
var SCOPE_ON_START_SPAN_FIELD = "_sentryScope";
var ISOLATION_SCOPE_ON_START_SPAN_FIELD = "_sentryIsolationScope";
var TRACER_PROVIDER_SPAN_FIELD = /* @__PURE__ */ Symbol.for("sentry.tracerProviderSpan");
function setCapturedScopesOnSpan(span, scope, isolationScope) {
  if (span) {
    addNonEnumerableProperty(span, ISOLATION_SCOPE_ON_START_SPAN_FIELD, makeWeakRef(isolationScope));
    addNonEnumerableProperty(span, SCOPE_ON_START_SPAN_FIELD, scope);
  }
}
__name(setCapturedScopesOnSpan, "setCapturedScopesOnSpan");
function getCapturedScopesOnSpan(span) {
  const spanWithScopes = span;
  return {
    scope: spanWithScopes[SCOPE_ON_START_SPAN_FIELD],
    isolationScope: derefWeakRef(spanWithScopes[ISOLATION_SCOPE_ON_START_SPAN_FIELD])
  };
}
__name(getCapturedScopesOnSpan, "getCapturedScopesOnSpan");
function markSpanAsTracerProviderSpan(span) {
  addNonEnumerableProperty(span, TRACER_PROVIDER_SPAN_FIELD, true);
}
__name(markSpanAsTracerProviderSpan, "markSpanAsTracerProviderSpan");
function spanIsTracerProviderSpan(span) {
  return span[TRACER_PROVIDER_SPAN_FIELD] === true;
}
__name(spanIsTracerProviderSpan, "spanIsTracerProviderSpan");
var SENTRY_BAGGAGE_KEY_PREFIX = "sentry-";
function baggageHeaderToDynamicSamplingContext(baggageHeader) {
  const baggageObject = parseBaggageHeader(baggageHeader);
  if (!baggageObject) return;
  const dynamicSamplingContext = Object.entries(baggageObject).reduce((acc, [key, value]) => {
    if (key.startsWith("sentry-")) {
      const nonPrefixedKey = key.slice(7);
      acc[nonPrefixedKey] = value;
    }
    return acc;
  }, {});
  if (Object.keys(dynamicSamplingContext).length > 0) return dynamicSamplingContext;
  else return;
}
__name(baggageHeaderToDynamicSamplingContext, "baggageHeaderToDynamicSamplingContext");
function dynamicSamplingContextToSentryBaggageHeader(dynamicSamplingContext) {
  if (!dynamicSamplingContext) return;
  return objectToBaggageHeader(Object.entries(dynamicSamplingContext).reduce((acc, [dscKey, dscValue]) => {
    if (dscValue) acc[`${SENTRY_BAGGAGE_KEY_PREFIX}${dscKey}`] = dscValue;
    return acc;
  }, {}));
}
__name(dynamicSamplingContextToSentryBaggageHeader, "dynamicSamplingContextToSentryBaggageHeader");
function parseBaggageHeader(baggageHeader) {
  if (!baggageHeader || !isString(baggageHeader) && !Array.isArray(baggageHeader)) return;
  if (Array.isArray(baggageHeader)) return baggageHeader.reduce((acc, curr) => {
    const currBaggageObject = baggageHeaderToObject(curr);
    Object.entries(currBaggageObject).forEach(([key, value]) => {
      acc[key] = value;
    });
    return acc;
  }, {});
  return baggageHeaderToObject(baggageHeader);
}
__name(parseBaggageHeader, "parseBaggageHeader");
function baggageHeaderToObject(baggageHeader) {
  return baggageHeader.split(",").map((baggageEntry) => {
    const eqIdx = baggageEntry.indexOf("=");
    if (eqIdx === -1) return [];
    return [baggageEntry.slice(0, eqIdx), baggageEntry.slice(eqIdx + 1)].map((keyOrValue) => {
      try {
        return decodeURIComponent(keyOrValue.trim());
      } catch {
        return;
      }
    });
  }).reduce((acc, [key, value]) => {
    if (key && value) acc[key] = value;
    return acc;
  }, {});
}
__name(baggageHeaderToObject, "baggageHeaderToObject");
function objectToBaggageHeader(object) {
  if (Object.keys(object).length === 0) return;
  return Object.entries(object).reduce((baggageHeader, [objectKey, objectValue], currentIndex) => {
    const baggageEntry = `${encodeURIComponent(objectKey)}=${encodeURIComponent(objectValue)}`;
    const newBaggageHeader = currentIndex === 0 ? baggageEntry : `${baggageHeader},${baggageEntry}`;
    if (newBaggageHeader.length > 8192) {
      DEBUG_BUILD && debug.warn(`Not adding key: ${objectKey} with val: ${objectValue} to baggage header due to exceeding baggage size limits.`);
      return baggageHeader;
    } else return newBaggageHeader;
  }, "");
}
__name(objectToBaggageHeader, "objectToBaggageHeader");
var ORG_ID_REGEX = /^o(\d+)\./;
var DSN_REGEX = /^(?:(\w+):)\/\/(?:(\w+)(?::(\w+)?)?@)((?:\[[:.%\w]+\]|[\w.-]+))(?::(\d+))?\/(.+)/;
function isValidProtocol(protocol) {
  return protocol === "http" || protocol === "https";
}
__name(isValidProtocol, "isValidProtocol");
function dsnToString(dsn, withPassword = false) {
  const { host, path, pass, port, projectId, protocol, publicKey } = dsn;
  return `${protocol}://${publicKey}${withPassword && pass ? `:${pass}` : ""}@${host}${port ? `:${port}` : ""}/${path ? `${path}/` : path}${projectId}`;
}
__name(dsnToString, "dsnToString");
function dsnFromString(str) {
  const match = DSN_REGEX.exec(str);
  if (!match) {
    consoleSandbox(() => {
      console.error(`Invalid Sentry Dsn: ${str}`);
    });
    return;
  }
  const [protocol, publicKey, pass = "", host = "", port = "", lastPath = ""] = match.slice(1);
  let path = "";
  let projectId = lastPath;
  const split = projectId.split("/");
  if (split.length > 1) {
    path = split.slice(0, -1).join("/");
    projectId = split.pop();
  }
  if (projectId) {
    const projectMatch = projectId.match(/^\d+/);
    if (projectMatch) projectId = projectMatch[0];
  }
  return dsnFromComponents({
    host,
    pass,
    path,
    projectId,
    port,
    protocol,
    publicKey
  });
}
__name(dsnFromString, "dsnFromString");
function dsnFromComponents(components) {
  return {
    protocol: components.protocol,
    publicKey: components.publicKey || "",
    pass: components.pass || "",
    host: components.host,
    port: components.port || "",
    path: components.path || "",
    projectId: components.projectId
  };
}
__name(dsnFromComponents, "dsnFromComponents");
function validateDsn(dsn) {
  if (!DEBUG_BUILD) return true;
  const { port, projectId, protocol } = dsn;
  if ([
    "protocol",
    "publicKey",
    "host",
    "projectId"
  ].find((component) => {
    if (!dsn[component]) {
      debug.error(`Invalid Sentry Dsn: ${component} missing`);
      return true;
    }
    return false;
  })) return false;
  if (!projectId.match(/^\d+$/)) {
    debug.error(`Invalid Sentry Dsn: Invalid projectId ${projectId}`);
    return false;
  }
  if (!isValidProtocol(protocol)) {
    debug.error(`Invalid Sentry Dsn: Invalid protocol ${protocol}`);
    return false;
  }
  if (port && isNaN(parseInt(port, 10))) {
    debug.error(`Invalid Sentry Dsn: Invalid port ${port}`);
    return false;
  }
  return true;
}
__name(validateDsn, "validateDsn");
function extractOrgIdFromDsnHost(host) {
  return host.match(ORG_ID_REGEX)?.[1];
}
__name(extractOrgIdFromDsnHost, "extractOrgIdFromDsnHost");
function extractOrgIdFromClient(client) {
  const options = client.getOptions();
  const { host } = client.getDsn() || {};
  let org_id;
  if (options.orgId) org_id = String(options.orgId);
  else if (host) org_id = extractOrgIdFromDsnHost(host);
  return org_id;
}
__name(extractOrgIdFromClient, "extractOrgIdFromClient");
function makeDsn(from) {
  const components = typeof from === "string" ? dsnFromString(from) : dsnFromComponents(from);
  if (!components || !validateDsn(components)) return;
  return components;
}
__name(makeDsn, "makeDsn");
function parseSampleRate(sampleRate) {
  if (typeof sampleRate === "boolean") return Number(sampleRate);
  const rate = typeof sampleRate === "string" ? parseFloat(sampleRate) : sampleRate;
  if (typeof rate !== "number" || isNaN(rate) || rate < 0 || rate > 1) return;
  return rate;
}
__name(parseSampleRate, "parseSampleRate");
var TRACEPARENT_REGEXP = /* @__PURE__ */ new RegExp("^[ \\t]*([0-9a-f]{32})?-?([0-9a-f]{16})?-?([01])?[ \\t]*$");
function extractTraceparentData(traceparent) {
  if (!traceparent) return;
  const matches = traceparent.match(TRACEPARENT_REGEXP);
  if (!matches) return;
  let parentSampled;
  if (matches[3] === "1") parentSampled = true;
  else if (matches[3] === "0") parentSampled = false;
  return {
    traceId: matches[1],
    parentSampled,
    parentSpanId: matches[2]
  };
}
__name(extractTraceparentData, "extractTraceparentData");
function isContinuingTrace(propagationContext) {
  return !!propagationContext.parentSpanId || !!propagationContext.dsc;
}
__name(isContinuingTrace, "isContinuingTrace");
function propagationContextFromHeaders(sentryTrace, baggage) {
  const traceparentData = extractTraceparentData(sentryTrace);
  const dynamicSamplingContext = baggageHeaderToDynamicSamplingContext(baggage);
  if (!traceparentData?.traceId) return {
    traceId: generateTraceId(),
    sampleRand: safeMathRandom()
  };
  const sampleRand = getSampleRandFromTraceparentAndDsc(traceparentData, dynamicSamplingContext);
  if (dynamicSamplingContext) dynamicSamplingContext.sample_rand = sampleRand.toString();
  const { traceId, parentSpanId, parentSampled } = traceparentData;
  return {
    traceId,
    parentSpanId,
    sampled: parentSampled,
    dsc: dynamicSamplingContext,
    sampleRand
  };
}
__name(propagationContextFromHeaders, "propagationContextFromHeaders");
function generateSentryTraceHeader(traceId = generateTraceId(), spanId = generateSpanId(), sampled) {
  let sampledString = "";
  if (sampled !== void 0) sampledString = sampled ? "-1" : "-0";
  return `${traceId}-${spanId}${sampledString}`;
}
__name(generateSentryTraceHeader, "generateSentryTraceHeader");
function generateTraceparentHeader(traceId = generateTraceId(), spanId = generateSpanId(), sampled) {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}
__name(generateTraceparentHeader, "generateTraceparentHeader");
function getSampleRandFromTraceparentAndDsc(traceparentData, dsc) {
  const parsedSampleRand = parseSampleRate(dsc?.sample_rand);
  if (parsedSampleRand !== void 0) return parsedSampleRand;
  const parsedSampleRate = parseSampleRate(dsc?.sample_rate);
  if (parsedSampleRate && traceparentData?.parentSampled !== void 0) return traceparentData.parentSampled ? safeMathRandom() * parsedSampleRate : parsedSampleRate + safeMathRandom() * (1 - parsedSampleRate);
  else return safeMathRandom();
}
__name(getSampleRandFromTraceparentAndDsc, "getSampleRandFromTraceparentAndDsc");
function shouldContinueTrace(client, baggageOrgId) {
  const clientOrgId = extractOrgIdFromClient(client);
  if (baggageOrgId && clientOrgId && baggageOrgId !== clientOrgId) {
    DEBUG_BUILD && debug.log(`Won't continue trace because org IDs don't match (incoming baggage: ${baggageOrgId}, SDK options: ${clientOrgId})`);
    return false;
  }
  if (client.getOptions().strictTraceContinuation || false) {
    if (baggageOrgId && !clientOrgId || !baggageOrgId && clientOrgId) {
      DEBUG_BUILD && debug.log(`Starting a new trace because strict trace continuation is enabled but one org ID is missing (incoming baggage: ${baggageOrgId}, Sentry client: ${clientOrgId})`);
      return false;
    }
  }
  return true;
}
__name(shouldContinueTrace, "shouldContinueTrace");
var SCOPE_SPAN_FIELD = "span";
function _setSpanForScope(scope, span) {
  if (span) scope.refs[SCOPE_SPAN_FIELD] = makeWeakRef(span);
  else delete scope.refs[SCOPE_SPAN_FIELD];
}
__name(_setSpanForScope, "_setSpanForScope");
function _getSpanForScope(scope) {
  return derefWeakRef(scope.refs[SCOPE_SPAN_FIELD]);
}
__name(_getSpanForScope, "_getSpanForScope");
function spanToTransactionTraceContext(span) {
  const { spanId: span_id, traceId: trace_id } = span.spanContext();
  const { data, op, parent_span_id, status, origin, links } = spanToStaticSpanJSON(span);
  return {
    parent_span_id,
    span_id,
    trace_id,
    data,
    op,
    status,
    origin,
    links
  };
}
__name(spanToTransactionTraceContext, "spanToTransactionTraceContext");
function spanToTraceContext(span) {
  const { spanId, traceId: trace_id, isRemote } = span.spanContext();
  const parent_span_id = isRemote ? spanId : spanToStaticSpanJSON(span).parent_span_id;
  const scope = getCapturedScopesOnSpan(span).scope;
  return {
    parent_span_id,
    span_id: isRemote ? scope?.getPropagationContext().propagationSpanId || generateSpanId() : spanId,
    trace_id
  };
}
__name(spanToTraceContext, "spanToTraceContext");
function spanToTraceHeader(span) {
  const { traceId, spanId } = span.spanContext();
  return generateSentryTraceHeader(traceId, spanId, spanIsSampled(span));
}
__name(spanToTraceHeader, "spanToTraceHeader");
function spanToTraceparentHeader(span) {
  const { traceId, spanId } = span.spanContext();
  return generateTraceparentHeader(traceId, spanId, spanIsSampled(span));
}
__name(spanToTraceparentHeader, "spanToTraceparentHeader");
function convertSpanLinksForEnvelope(links) {
  if (links && links.length > 0) return links.map(({ context: { spanId, traceId, traceFlags, ...restContext }, attributes }) => ({
    span_id: spanId,
    trace_id: traceId,
    sampled: traceFlags === 1,
    attributes,
    ...restContext
  }));
  else return;
}
__name(convertSpanLinksForEnvelope, "convertSpanLinksForEnvelope");
function getStreamedSpanLinks(links) {
  if (links?.length) return links.map(({ context: { spanId, traceId, traceFlags }, attributes }) => ({
    span_id: spanId,
    trace_id: traceId,
    sampled: traceFlags === 1,
    attributes
  }));
  else return;
}
__name(getStreamedSpanLinks, "getStreamedSpanLinks");
function spanTimeInputToSeconds(input) {
  if (typeof input === "number") return ensureTimestampInSeconds(input);
  if (Array.isArray(input)) return input[0] + input[1] / 1e9;
  if (input instanceof Date) return ensureTimestampInSeconds(input.getTime());
  return timestampInSeconds();
}
__name(spanTimeInputToSeconds, "spanTimeInputToSeconds");
function ensureTimestampInSeconds(timestamp) {
  return timestamp > 9999999999 ? timestamp / 1e3 : timestamp;
}
__name(ensureTimestampInSeconds, "ensureTimestampInSeconds");
function otelTimeInputToSeconds(input) {
  if (typeof input !== "number") return spanTimeInputToSeconds(input);
  if (input < 1e12) return performanceTimeToSeconds(input) ?? timestampInSeconds();
  return input / 1e3;
}
__name(otelTimeInputToSeconds, "otelTimeInputToSeconds");
function spanToStaticSpanJSON(span) {
  if (spanIsSentrySpan(span)) return span.getStaticSpanJSON();
  const { spanId: span_id, traceId: trace_id } = span.spanContext();
  if (spanIsOpenTelemetrySdkTraceBaseSpan(span)) {
    const { attributes, startTime, name, endTime, status, links } = span;
    return {
      span_id,
      trace_id,
      data: attributes,
      description: name,
      parent_span_id: getOtelParentSpanId(span),
      start_timestamp: spanTimeInputToSeconds(startTime),
      timestamp: spanTimeInputToSeconds(endTime) || void 0,
      status: getStatusMessage(status),
      op: attributes[Vb],
      origin: attributes[Wb],
      links: convertSpanLinksForEnvelope(links)
    };
  }
  return {
    span_id,
    trace_id,
    start_timestamp: 0,
    status: "ok",
    data: {}
  };
}
__name(spanToStaticSpanJSON, "spanToStaticSpanJSON");
function spanToJSON(span) {
  if (spanIsSentrySpan(span)) return span.getSpanJSON();
  const { spanId: span_id, traceId: trace_id } = span.spanContext();
  if (spanIsOpenTelemetrySdkTraceBaseSpan(span)) {
    const { attributes, startTime, name, endTime, status, links } = span;
    return {
      name,
      span_id,
      trace_id,
      parent_span_id: getOtelParentSpanId(span),
      start_timestamp: spanTimeInputToSeconds(startTime),
      end_timestamp: spanTimeInputToSeconds(endTime) || void 0,
      is_segment: spanIsSegment(span),
      status: getSimpleStatus(status),
      attributes: addStatusMessageAttribute(attributes, status),
      links: getStreamedSpanLinks(links)
    };
  }
  return {
    span_id,
    trace_id,
    start_timestamp: 0,
    name: "",
    status: "ok",
    is_segment: spanIsSegment(span),
    attributes: {}
  };
}
__name(spanToJSON, "spanToJSON");
function getOtelParentSpanId(span) {
  return "parentSpanId" in span ? span.parentSpanId : "parentSpanContext" in span ? span.parentSpanContext?.spanId : void 0;
}
__name(getOtelParentSpanId, "getOtelParentSpanId");
function streamedSpanJsonToSerializedSpan(spanJson) {
  return {
    ...spanJson,
    end_timestamp: spanJson.end_timestamp ?? spanJson.start_timestamp,
    attributes: serializeAttributes(spanJson.attributes),
    links: spanJson.links?.map((link) => ({
      ...link,
      attributes: serializeAttributes(link.attributes)
    }))
  };
}
__name(streamedSpanJsonToSerializedSpan, "streamedSpanJsonToSerializedSpan");
function spanIsOpenTelemetrySdkTraceBaseSpan(span) {
  const castSpan = span;
  return !!castSpan.attributes && !!castSpan.startTime && !!castSpan.name && !!castSpan.endTime && !!castSpan.status;
}
__name(spanIsOpenTelemetrySdkTraceBaseSpan, "spanIsOpenTelemetrySdkTraceBaseSpan");
function spanIsSentrySpan(span) {
  return typeof span.getSpanJSON === "function";
}
__name(spanIsSentrySpan, "spanIsSentrySpan");
function spanIsSampled(span) {
  const { traceFlags } = span.spanContext();
  return traceFlags === 1;
}
__name(spanIsSampled, "spanIsSampled");
function getStatusMessage(status) {
  if (!status || status.code === 0) return "ok";
  if (status.code === 1) return "ok";
  return status.message && isStatusErrorMessageValid(status.message) ? status.message : "internal_error";
}
__name(getStatusMessage, "getStatusMessage");
function getSimpleStatus(status) {
  return !status || status.code === 1 || status.code === 0 || status.message === "cancelled" ? "ok" : "error";
}
__name(getSimpleStatus, "getSimpleStatus");
function addStatusMessageAttribute(attributes, status) {
  const statusMessage = getSimpleStatus(status) === "error" ? status?.message : void 0;
  return {
    ...statusMessage && { [kg]: statusMessage },
    ...attributes
  };
}
__name(addStatusMessageAttribute, "addStatusMessageAttribute");
var CHILD_SPANS_FIELD = "_sentryChildSpans";
var ROOT_SPAN_FIELD = "_sentryRootSpan";
function addChildSpanToSpan(span, childSpan) {
  const rootSpan = span[ROOT_SPAN_FIELD] || span;
  addNonEnumerableProperty(childSpan, ROOT_SPAN_FIELD, rootSpan);
  childSpan.setAttribute(mg, void 0);
  if (!spanIsSampled(span)) return;
  if (!span.isRecording() && !rootSpan.isRecording()) return;
  if (span[CHILD_SPANS_FIELD]) span[CHILD_SPANS_FIELD].add(childSpan);
  else addNonEnumerableProperty(span, CHILD_SPANS_FIELD, /* @__PURE__ */ new Set([childSpan]));
}
__name(addChildSpanToSpan, "addChildSpanToSpan");
function getSpanDescendants(span) {
  const resultSet = /* @__PURE__ */ new Set();
  function addSpanChildren(span2) {
    if (resultSet.has(span2)) return;
    else if (spanIsSampled(span2)) {
      resultSet.add(span2);
      const childSpans = span2[CHILD_SPANS_FIELD] ? Array.from(span2[CHILD_SPANS_FIELD]) : [];
      for (const childSpan of childSpans) addSpanChildren(childSpan);
    }
  }
  __name(addSpanChildren, "addSpanChildren");
  addSpanChildren(span);
  return Array.from(resultSet);
}
__name(getSpanDescendants, "getSpanDescendants");
var getRootSpan = INTERNAL_getSegmentSpan;
function INTERNAL_getSegmentSpan(span) {
  return span[ROOT_SPAN_FIELD] || span;
}
__name(INTERNAL_getSegmentSpan, "INTERNAL_getSegmentSpan");
function spanIsSegment(span) {
  return span === INTERNAL_getSegmentSpan(span);
}
__name(spanIsSegment, "spanIsSegment");
function getActiveSpan(scope) {
  const acs = getAsyncContextStrategy(getMainCarrier());
  if (acs.getActiveSpan) return acs.getActiveSpan(scope);
  return _getSpanForScope(scope || getCurrentScope());
}
__name(getActiveSpan, "getActiveSpan");
function INTERNAL_setSegmentNameSourceIfSegment(span, source) {
  if (spanIsSegment(span)) span.setAttribute(mg, source);
}
__name(INTERNAL_setSegmentNameSourceIfSegment, "INTERNAL_setSegmentNameSourceIfSegment");
function hasSpansEnabled(maybeOptions) {
  if (typeof __SENTRY_TRACING__ === "boolean" && !__SENTRY_TRACING__) return false;
  const options = maybeOptions || getClient()?.getOptions();
  return !!options && (options.tracesSampleRate != null || !!options.tracesSampler);
}
__name(hasSpansEnabled, "hasSpansEnabled");
function logIgnoredSpan(droppedSpan) {
  debug.log(`Ignoring span ${droppedSpan.op} - ${droppedSpan.description} because it matches \`ignoreSpans\`.`);
}
__name(logIgnoredSpan, "logIgnoredSpan");
function shouldIgnoreSpan(span, ignoreSpans) {
  if (!ignoreSpans?.length) return false;
  for (const pattern of ignoreSpans) {
    if (isStringOrRegExp(pattern)) {
      if (span.description && isMatchingPattern(span.description, pattern)) {
        DEBUG_BUILD && logIgnoredSpan(span);
        return true;
      }
      continue;
    }
    const hasAttributes = !!pattern.attributes && Object.keys(pattern.attributes).length > 0;
    if (!pattern.name && !pattern.op && !hasAttributes) continue;
    const nameMatches = pattern.name ? span.description && isMatchingPattern(span.description, pattern.name) : true;
    const opMatches = pattern.op ? span.op && isMatchingPattern(span.op, pattern.op) : true;
    const attrsMatch = pattern.attributes ? Object.entries(pattern.attributes).every(([key, valuePattern]) => _matchesAttributeValue(span.attributes?.[key], valuePattern)) : true;
    if (nameMatches && opMatches && attrsMatch) {
      DEBUG_BUILD && logIgnoredSpan(span);
      return true;
    }
  }
  return false;
}
__name(shouldIgnoreSpan, "shouldIgnoreSpan");
function _matchesAttributeValue(actual, pat) {
  if (typeof actual === "string" && (typeof pat === "string" || pat instanceof RegExp)) return isMatchingPattern(actual, pat);
  if (Array.isArray(actual) && Array.isArray(pat)) return actual.length === pat.length && actual.every((v, i) => v === pat[i]);
  return actual === pat;
}
__name(_matchesAttributeValue, "_matchesAttributeValue");
function reparentChildSpans(spans, dropSpan) {
  const droppedSpanParentId = dropSpan.parent_span_id;
  const droppedSpanId = dropSpan.span_id;
  if (!droppedSpanParentId) return;
  for (const span of spans) if (span.parent_span_id === droppedSpanId) span.parent_span_id = droppedSpanParentId;
}
__name(reparentChildSpans, "reparentChildSpans");
function isStringOrRegExp(value) {
  return typeof value === "string" || value instanceof RegExp;
}
__name(isStringOrRegExp, "isStringOrRegExp");
var installedIntegrations = [];
function filterDuplicates(integrations) {
  const integrationsByName = {};
  integrations.forEach((currentInstance) => {
    const { name } = currentInstance;
    const existingInstance = integrationsByName[name];
    if (existingInstance && !existingInstance.isDefaultInstance && currentInstance.isDefaultInstance) return;
    integrationsByName[name] = currentInstance;
  });
  return Object.values(integrationsByName);
}
__name(filterDuplicates, "filterDuplicates");
function getIntegrationsToSetup(options) {
  const defaultIntegrations = options.defaultIntegrations || [];
  const userIntegrations = options.integrations;
  defaultIntegrations.forEach((integration) => {
    integration.isDefaultInstance = true;
  });
  let integrations;
  if (Array.isArray(userIntegrations)) integrations = [...defaultIntegrations, ...userIntegrations];
  else if (typeof userIntegrations === "function") {
    const resolvedUserIntegrations = userIntegrations(defaultIntegrations);
    integrations = Array.isArray(resolvedUserIntegrations) ? resolvedUserIntegrations : [resolvedUserIntegrations];
  } else integrations = defaultIntegrations;
  return filterDuplicates(integrations);
}
__name(getIntegrationsToSetup, "getIntegrationsToSetup");
function setupIntegrations(client, integrations) {
  const integrationIndex = {};
  integrations.forEach((integration) => {
    if (integration?.beforeSetup) integration.beforeSetup(client);
  });
  integrations.forEach((integration) => {
    if (integration) setupIntegration(client, integration, integrationIndex);
  });
  return integrationIndex;
}
__name(setupIntegrations, "setupIntegrations");
function afterSetupIntegrations(client, integrations) {
  for (const integration of integrations) if (integration?.afterAllSetup) integration.afterAllSetup(client);
}
__name(afterSetupIntegrations, "afterSetupIntegrations");
function setupIntegration(client, integration, integrationIndex) {
  if (integrationIndex[integration.name]) {
    DEBUG_BUILD && debug.log(`Integration skipped because it was already installed: ${integration.name}`);
    return;
  }
  integrationIndex[integration.name] = integration;
  if (!installedIntegrations.includes(integration.name) && typeof integration.setupOnce === "function") {
    integration.setupOnce();
    installedIntegrations.push(integration.name);
  }
  if (integration.setup && typeof integration.setup === "function") integration.setup(client);
  if (typeof integration.preprocessEvent === "function") {
    const callback = integration.preprocessEvent.bind(integration);
    client.on("preprocessEvent", (event, hint) => callback(event, hint, client));
  }
  if (typeof integration.processEvent === "function") {
    const callback = integration.processEvent.bind(integration);
    const processor = Object.assign((event, hint) => callback(event, hint, client), { id: integration.name });
    client.addEventProcessor(processor);
  }
  ["processSpan", "processSegmentSpan"].forEach((hook) => {
    const callback = integration[hook];
    if (typeof callback === "function") client.on(hook, (span) => callback.call(integration, span, client));
  });
  DEBUG_BUILD && debug.log(`Integration installed: ${integration.name}`);
}
__name(setupIntegration, "setupIntegration");
// @__NO_SIDE_EFFECTS__
function defineIntegration(fn2, config) {
  return (...args) => {
    const options = isPlainObject(args[0]) ? { ...args[0] } : args[0];
    const integration = fn2(...args);
    integration._options = options;
    integration._libraryOptions = config?.libraryOptions;
    return integration;
  };
}
__name(defineIntegration, "defineIntegration");
var DEFAULT_ENVIRONMENT = "production";
var NON_RECORDING_SPAN_FIELD = /* @__PURE__ */ Symbol.for("sentry.nonRecordingSpan");
var SentryNonRecordingSpan = class {
  static {
    __name(this, "SentryNonRecordingSpan");
  }
  constructor(spanContext = {}) {
    this._traceId = spanContext.traceId || generateTraceId();
    this._spanId = spanContext.spanId || generateSpanId();
    this.dropReason = spanContext.dropReason;
    addNonEnumerableProperty(this, NON_RECORDING_SPAN_FIELD, true);
  }
  /** @inheritdoc */
  spanContext() {
    return {
      spanId: this._spanId,
      traceId: this._traceId,
      traceFlags: 0
    };
  }
  /** @inheritdoc */
  end(_timestamp) {
  }
  /** @inheritdoc */
  setAttribute(_key, _value) {
    return this;
  }
  /** @inheritdoc */
  setAttributes(_values) {
    return this;
  }
  /** @inheritdoc */
  setStatus(_status) {
    return this;
  }
  /** @inheritdoc */
  updateName(_name) {
    return this;
  }
  /** @inheritdoc */
  isRecording() {
    return false;
  }
  /** @inheritdoc */
  addEvent(_name, _attributesOrStartTime, _startTime) {
    return this;
  }
  /** @inheritDoc */
  addLink(_link) {
    return this;
  }
  /** @inheritDoc */
  addLinks(_links) {
    return this;
  }
  /**
  * This should generally not be used,
  * but we need it for being compliant with the OTEL Span interface.
  *
  * @hidden
  * @internal
  */
  recordException(_exception, _time) {
  }
};
function spanIsNonRecordingSpan(span) {
  return !!span && span[NON_RECORDING_SPAN_FIELD] === true;
}
__name(spanIsNonRecordingSpan, "spanIsNonRecordingSpan");
var FROZEN_DSC_FIELD = "_frozenDsc";
function freezeDscOnSpan(span, dsc) {
  addNonEnumerableProperty(span, FROZEN_DSC_FIELD, dsc);
}
__name(freezeDscOnSpan, "freezeDscOnSpan");
function getDynamicSamplingContextFromClient(trace_id, client) {
  const options = client.getOptions();
  const { publicKey: public_key } = client.getDsn() || {};
  const dsc = {
    environment: options.environment || "production",
    release: options.release,
    public_key,
    trace_id,
    org_id: extractOrgIdFromClient(client)
  };
  client.emit("createDsc", dsc);
  return dsc;
}
__name(getDynamicSamplingContextFromClient, "getDynamicSamplingContextFromClient");
function getDynamicSamplingContextFromScope(client, scope) {
  if (getExternalPropagationContext()) return;
  const propagationContext = scope.getPropagationContext();
  return propagationContext.dsc || getDynamicSamplingContextFromClient(propagationContext.traceId, client);
}
__name(getDynamicSamplingContextFromScope, "getDynamicSamplingContextFromScope");
function getDynamicSamplingContextFromSpan(span) {
  const client = getClient();
  if (!client) return {};
  const rootSpan = getRootSpan(span);
  const rootSpanJson = spanToStaticSpanJSON(rootSpan);
  const rootSpanAttributes = rootSpanJson.data;
  const traceState = rootSpan.spanContext().traceState;
  const rootSpanSampleRate = traceState?.get("sentry.sample_rate") ?? rootSpanAttributes["sentry.sample_rate"] ?? rootSpanAttributes["sentry.previous_trace_sample_rate"];
  function applyLocalSampleRateToDsc(dsc2) {
    if (typeof rootSpanSampleRate === "number" || typeof rootSpanSampleRate === "string") dsc2.sample_rate = `${rootSpanSampleRate}`;
    return dsc2;
  }
  __name(applyLocalSampleRateToDsc, "applyLocalSampleRateToDsc");
  const frozenDsc = rootSpan[FROZEN_DSC_FIELD];
  if (frozenDsc) return applyLocalSampleRateToDsc(frozenDsc);
  const isNonRecordingRoot = spanIsNonRecordingSpan(rootSpan);
  const isIgnoredRoot = isNonRecordingRoot && rootSpan.dropReason === "ignored";
  if (isNonRecordingRoot && (!hasSpansEnabled(client.getOptions()) || isIgnoredRoot)) {
    const capturedScope = getCapturedScopesOnSpan(rootSpan).scope;
    const scopeDsc = capturedScope && getDynamicSamplingContextFromScope(client, capturedScope);
    if (scopeDsc) {
      const dsc2 = { ...scopeDsc };
      if (isIgnoredRoot) dsc2.sampled = "false";
      return applyLocalSampleRateToDsc(dsc2);
    }
  }
  const traceStateDsc = traceState?.get("sentry.dsc");
  const dscOnTraceState = traceStateDsc && baggageHeaderToDynamicSamplingContext(traceStateDsc);
  if (dscOnTraceState) return applyLocalSampleRateToDsc(dscOnTraceState);
  const dsc = getDynamicSamplingContextFromClient(span.spanContext().traceId, client);
  const source = rootSpanAttributes[mg];
  const name = rootSpanJson.description;
  if (source !== "url" && name) dsc.transaction = name;
  if (hasSpansEnabled()) {
    const propagationContext = getCapturedScopesOnSpan(rootSpan).scope?.getPropagationContext();
    const sampled = spanIsSampled(rootSpan);
    dsc.sampled = String(sampled);
    dsc.sample_rand = traceState?.get("sentry.sample_rand") ?? propagationContext?.sampleRand.toString();
    if (rootSpanSampleRate == null && typeof propagationContext?.sampled === "boolean") dsc.sample_rate = sampled ? "1" : "0";
  }
  applyLocalSampleRateToDsc(dsc);
  client.emit("createDsc", dsc, rootSpan);
  return dsc;
}
__name(getDynamicSamplingContextFromSpan, "getDynamicSamplingContextFromSpan");
function applyScopeDataToEvent(event, data) {
  const { fingerprint, breadcrumbs, sdkProcessingMetadata } = data;
  applyDataToEvent(event, data);
  applyFingerprintToEvent(event, fingerprint);
  applyBreadcrumbsToEvent(event, breadcrumbs);
  applySdkMetadataToEvent(event, sdkProcessingMetadata);
}
__name(applyScopeDataToEvent, "applyScopeDataToEvent");
function mergeScopeData(data, mergeData) {
  const { extra, tags, attributes, user, contexts, level, sdkProcessingMetadata, breadcrumbs, fingerprint, eventProcessors, attachments, propagationContext, transactionName } = mergeData;
  mergeAndOverwriteScopeData(data, "extra", extra);
  mergeAndOverwriteScopeData(data, "tags", tags);
  mergeAndOverwriteScopeData(data, "attributes", attributes);
  mergeAndOverwriteScopeData(data, "user", user);
  mergeAndOverwriteScopeData(data, "contexts", contexts);
  data.sdkProcessingMetadata = merge(data.sdkProcessingMetadata, sdkProcessingMetadata, 2);
  if (level) data.level = level;
  if (transactionName) data.transactionName = transactionName;
  if (breadcrumbs.length) data.breadcrumbs = [...data.breadcrumbs, ...breadcrumbs];
  if (fingerprint.length) data.fingerprint = [...data.fingerprint, ...fingerprint];
  if (eventProcessors.length) data.eventProcessors = [...data.eventProcessors, ...eventProcessors];
  if (attachments.length) data.attachments = [...data.attachments, ...attachments];
  data.propagationContext = {
    ...data.propagationContext,
    ...propagationContext
  };
}
__name(mergeScopeData, "mergeScopeData");
function mergeAndOverwriteScopeData(data, prop, mergeVal) {
  data[prop] = merge(data[prop], mergeVal, 1);
}
__name(mergeAndOverwriteScopeData, "mergeAndOverwriteScopeData");
function getCombinedScopeData(isolationScope, currentScope) {
  const scopeData = getGlobalScope().getScopeData();
  isolationScope && mergeScopeData(scopeData, isolationScope.getScopeData());
  currentScope && mergeScopeData(scopeData, currentScope.getScopeData());
  return scopeData;
}
__name(getCombinedScopeData, "getCombinedScopeData");
function applyDataToEvent(event, data) {
  const { extra, tags, user, contexts, level, transactionName } = data;
  if (Object.keys(extra).length) event.extra = {
    ...extra,
    ...event.extra
  };
  if (Object.keys(tags).length) event.tags = {
    ...tags,
    ...event.tags
  };
  if (Object.keys(user).length) event.user = {
    ...user,
    ...event.user
  };
  if (Object.keys(contexts).length) event.contexts = {
    ...contexts,
    ...event.contexts
  };
  if (level) event.level = level;
  if (transactionName && event.type !== "transaction") event.transaction = transactionName;
}
__name(applyDataToEvent, "applyDataToEvent");
function applyBreadcrumbsToEvent(event, breadcrumbs) {
  const mergedBreadcrumbs = [...event.breadcrumbs || [], ...breadcrumbs];
  event.breadcrumbs = mergedBreadcrumbs.length ? mergedBreadcrumbs : void 0;
}
__name(applyBreadcrumbsToEvent, "applyBreadcrumbsToEvent");
function applySdkMetadataToEvent(event, sdkProcessingMetadata) {
  event.sdkProcessingMetadata = {
    ...event.sdkProcessingMetadata,
    ...sdkProcessingMetadata
  };
}
__name(applySdkMetadataToEvent, "applySdkMetadataToEvent");
function applySpanToEvent(event, span) {
  event.contexts = {
    trace: spanToTraceContext(span),
    ...event.contexts
  };
  event.sdkProcessingMetadata = {
    dynamicSamplingContext: getDynamicSamplingContextFromSpan(span),
    ...event.sdkProcessingMetadata
  };
  const transactionName = spanToStaticSpanJSON(getRootSpan(span)).description;
  if (transactionName && !event.transaction && event.type === "transaction") event.transaction = transactionName;
}
__name(applySpanToEvent, "applySpanToEvent");
function applyFingerprintToEvent(event, fingerprint) {
  event.fingerprint = event.fingerprint ? Array.isArray(event.fingerprint) ? event.fingerprint : [event.fingerprint] : [];
  if (fingerprint) event.fingerprint = event.fingerprint.concat(fingerprint);
  if (!event.fingerprint.length) delete event.fingerprint;
}
__name(applyFingerprintToEvent, "applyFingerprintToEvent");
function safeCallback(message2, fn2, fallback) {
  let result;
  try {
    result = fn2();
  } catch (error2) {
    return recover(message2, error2, fallback);
  }
  if (isThenable(result)) return result.then(void 0, (error2) => recover(message2, error2, fallback));
  return result;
}
__name(safeCallback, "safeCallback");
function recover(message2, error2, fallback) {
  DEBUG_BUILD && debug.error(message2, error2);
  return fallback(error2);
}
__name(recover, "recover");
function isStaticBeforeSendSpanCallback(callback) {
  return !!callback && typeof callback === "function" && "_static" in callback && !!callback._static;
}
__name(isStaticBeforeSendSpanCallback, "isStaticBeforeSendSpanCallback");
function applyBeforeSendSpanCallback(span, beforeSendSpan) {
  return safeCallback(DEBUG_BUILD ? "The `beforeSendSpan` callback threw an error, sending the span unmodified:" : "", () => beforeSendSpan(span), () => span) || span;
}
__name(applyBeforeSendSpanCallback, "applyBeforeSendSpanCallback");
function spanJsonToSerializedStreamedSpan(span) {
  return streamedSpanJsonToSerializedSpan({
    trace_id: span.trace_id,
    span_id: span.span_id,
    parent_span_id: span.parent_span_id,
    name: span.description || "",
    start_timestamp: span.start_timestamp,
    end_timestamp: span.timestamp,
    status: !span.status || span.status === "ok" || span.status === "cancelled" ? "ok" : "error",
    is_segment: false,
    attributes: { ...span.data },
    links: span.links
  });
}
__name(spanJsonToSerializedStreamedSpan, "spanJsonToSerializedStreamedSpan");
function scopeContextsToSpanAttributes(contexts) {
  const attrs = {};
  const { response, profile, cloud_resource, culture, state } = contexts;
  if (response) {
    if (response.status_code != null) attrs[Ml] = response.status_code;
    if (response.body_size != null) attrs[wl] = response.body_size;
  }
  if (profile) {
    if (profile.profile_id) attrs[Xb] = profile.profile_id;
    if (profile.profiler_id) attrs[Jb] = profile.profiler_id;
  }
  if (cloud_resource) {
    for (const [key, value] of Object.entries(cloud_resource)) if (value != null) attrs[key] = value;
  }
  if (culture) {
    if (culture.locale) attrs[Ca] = culture.locale;
    if (culture.timezone) attrs[qa] = culture.timezone;
  }
  if (state?.state && typeof state.state.type === "string") attrs[ey] = state.state.type;
  const angular = contexts["angular"];
  if (angular) {
    const version = angular["version"];
    if (typeof version === "string" || typeof version === "number") attrs[Q] = version;
  }
  const react = contexts["react"];
  if (react) {
    const version = react["version"];
    if (typeof version === "string" || typeof version === "number") attrs[tm] = version;
  }
  return attrs;
}
__name(scopeContextsToSpanAttributes, "scopeContextsToSpanAttributes");
function captureSpan(span, client) {
  const spanJSON = spanToJSON(span);
  if (spanJSON.attributes) delete spanJSON.attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
  const segmentSpan = INTERNAL_getSegmentSpan(span);
  const serializedSegmentSpan = spanToJSON(segmentSpan);
  const { isolationScope: spanIsolationScope, scope: spanScope } = getCapturedScopesOnSpan(span);
  const finalScopeData = getCombinedScopeData(spanIsolationScope, spanScope);
  applyCommonSpanAttributes(spanJSON, serializedSegmentSpan, client, finalScopeData);
  client.emit("preprocessSpan", spanJSON);
  if (spanJSON.is_segment) {
    freezeDscOnSpan(segmentSpan, getDynamicSamplingContextFromSpan(segmentSpan));
    applyScopeToSegmentSpan(spanJSON, finalScopeData);
    applySdkMetadataToSegmentSpan(spanJSON, client);
    client.emit("processSegmentSpan", spanJSON);
  }
  client.emit("processSpan", spanJSON);
  const { beforeSendSpan, traceLifecycle } = client.getOptions();
  return {
    ...streamedSpanJsonToSerializedSpan(traceLifecycle !== "static" && beforeSendSpan && !isStaticBeforeSendSpanCallback(beforeSendSpan) ? applyBeforeSendSpanCallback(spanJSON, beforeSendSpan) : spanJSON),
    _segmentSpan: segmentSpan,
    _segmentNameAtCapture: serializedSegmentSpan.name
  };
}
__name(captureSpan, "captureSpan");
function applyScopeToSegmentSpan(segmentSpanJSON, scopeData) {
  safeSetSpanJSONAttributes(segmentSpanJSON, scopeContextsToSpanAttributes(scopeData.contexts));
}
__name(applyScopeToSegmentSpan, "applyScopeToSegmentSpan");
function safeSetSpanJSONAttributes(spanJSON, newAttributes) {
  const originalAttributes = spanJSON.attributes ?? (spanJSON.attributes = {});
  Object.entries(newAttributes).forEach(([key, value]) => {
    if (value != null && !(key in originalAttributes)) originalAttributes[key] = value;
  });
}
__name(safeSetSpanJSONAttributes, "safeSetSpanJSONAttributes");
function applySdkMetadataToSegmentSpan(segmentSpanJSON, client) {
  const integrationNames = client.getIntegrationNames();
  if (!integrationNames.length) return;
  safeSetSpanJSONAttributes(segmentSpanJSON, { [og]: integrationNames });
}
__name(applySdkMetadataToSegmentSpan, "applySdkMetadataToSegmentSpan");
function commonSpanAttributes(serializedSegmentSpan, client, scopeData, includeScopeAttributes = true) {
  const sdk = client.getSdkMetadata();
  const { release, environment } = client.getOptions();
  return {
    [wg]: "stream",
    [ug]: serializedSegmentSpan.name,
    [cg]: serializedSegmentSpan.span_id,
    [lg]: sdk?.sdk?.name,
    [pg]: sdk?.sdk?.version,
    [eg]: release,
    [ub]: environment || "production",
    [m_]: scopeData.user?.id,
    [r_]: scopeData.user?.email,
    [b_]: scopeData.user?.ip_address,
    [g_]: scopeData.user?.username,
    ...includeScopeAttributes ? scopeData.attributes : void 0
  };
}
__name(commonSpanAttributes, "commonSpanAttributes");
function applyCommonSpanAttributes(spanJSON, serializedSegmentSpan, client, scopeData) {
  safeSetSpanJSONAttributes(spanJSON, commonSpanAttributes(serializedSegmentSpan, client, scopeData));
}
__name(applyCommonSpanAttributes, "applyCommonSpanAttributes");
function captureStandaloneSpanWithStaticCallback(span, client, beforeSendSpan) {
  const spanJSON = spanToStaticSpanJSON(span);
  const serializedSegmentSpan = spanToJSON(INTERNAL_getSegmentSpan(span));
  const { isolationScope: spanIsolationScope, scope: spanScope } = getCapturedScopesOnSpan(span);
  const commonAttributes = commonSpanAttributes(serializedSegmentSpan, client, getCombinedScopeData(spanIsolationScope, spanScope), false);
  Object.entries(commonAttributes).forEach(([key, value]) => {
    if (value != null && !(key in spanJSON.data)) spanJSON.data[key] = value;
  });
  return spanJsonToSerializedStreamedSpan(applyBeforeSendSpanCallback(spanJSON, beforeSendSpan));
}
__name(captureStandaloneSpanWithStaticCallback, "captureStandaloneSpanWithStaticCallback");
function hasSpanStreamingEnabled(client) {
  return client.getOptions().traceLifecycle === "stream";
}
__name(hasSpanStreamingEnabled, "hasSpanStreamingEnabled");
function safeUnref(timer) {
  if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  return timer;
}
__name(safeUnref, "safeUnref");
function encodeUTF8(input) {
  const carrier = getSentryCarrier(GLOBAL_OBJ);
  return carrier.encodePolyfill ? carrier.encodePolyfill(input) : new TextEncoder().encode(input);
}
__name(encodeUTF8, "encodeUTF8");
function createEnvelope(headers, items = []) {
  return [headers, items];
}
__name(createEnvelope, "createEnvelope");
function addItemToEnvelope(envelope, newItem) {
  const [headers, items] = envelope;
  return [headers, [...items, newItem]];
}
__name(addItemToEnvelope, "addItemToEnvelope");
function forEachEnvelopeItem(envelope, callback) {
  const envelopeItems = envelope[1];
  for (const envelopeItem of envelopeItems) if (callback(envelopeItem, envelopeItem[0].type)) return true;
  return false;
}
__name(forEachEnvelopeItem, "forEachEnvelopeItem");
function envelopeContainsItemType(envelope, types) {
  return forEachEnvelopeItem(envelope, (_, type) => types.includes(type));
}
__name(envelopeContainsItemType, "envelopeContainsItemType");
function serializeEnvelope(envelope) {
  const [envHeaders, items] = envelope;
  let parts = JSON.stringify(envHeaders);
  function append(next) {
    if (typeof parts === "string") parts = typeof next === "string" ? parts + next : [encodeUTF8(parts), next];
    else parts.push(typeof next === "string" ? encodeUTF8(next) : next);
  }
  __name(append, "append");
  for (const item of items) {
    const [itemHeaders, payload] = item;
    append(`
${JSON.stringify(itemHeaders)}
`);
    if (typeof payload === "string" || payload instanceof Uint8Array) append(payload);
    else {
      let stringifiedPayload;
      try {
        stringifiedPayload = JSON.stringify(payload);
      } catch {
        stringifiedPayload = JSON.stringify(normalize(payload));
      }
      append(stringifiedPayload);
    }
  }
  return typeof parts === "string" ? parts : concatBuffers(parts);
}
__name(serializeEnvelope, "serializeEnvelope");
function concatBuffers(buffers) {
  const totalLength = buffers.reduce((acc, buf) => acc + buf.length, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const buffer of buffers) {
    merged.set(buffer, offset);
    offset += buffer.length;
  }
  return merged;
}
__name(concatBuffers, "concatBuffers");
function createAttachmentEnvelopeItem(attachment) {
  const buffer = typeof attachment.data === "string" ? encodeUTF8(attachment.data) : attachment.data;
  return [{
    type: "attachment",
    length: buffer.length,
    filename: attachment.filename,
    content_type: attachment.contentType,
    attachment_type: attachment.attachmentType
  }, buffer];
}
__name(createAttachmentEnvelopeItem, "createAttachmentEnvelopeItem");
var DATA_CATEGORY_OVERRIDES = {
  sessions: "session",
  event: "error",
  client_report: "internal",
  user_report: "default",
  replay_event: "replay",
  replay_recording: "replay",
  check_in: "monitor",
  raw_security: "security",
  log: "log_item",
  metric: "trace_metric"
};
function _isOverriddenType(type) {
  return type in DATA_CATEGORY_OVERRIDES;
}
__name(_isOverriddenType, "_isOverriddenType");
function envelopeItemTypeToDataCategory(type) {
  return _isOverriddenType(type) ? DATA_CATEGORY_OVERRIDES[type] : type;
}
__name(envelopeItemTypeToDataCategory, "envelopeItemTypeToDataCategory");
function getSdkMetadataForEnvelopeHeader(metadataOrEvent) {
  if (!metadataOrEvent?.sdk) return;
  const { name, version } = metadataOrEvent.sdk;
  return {
    name,
    version
  };
}
__name(getSdkMetadataForEnvelopeHeader, "getSdkMetadataForEnvelopeHeader");
function createEventEnvelopeHeaders(event, sdkInfo, tunnel, dsn) {
  const dynamicSamplingContext = event.sdkProcessingMetadata?.dynamicSamplingContext;
  return {
    event_id: event.event_id,
    sent_at: new Date(safeDateNow()).toISOString(),
    ...sdkInfo && { sdk: sdkInfo },
    ...!!tunnel && dsn && { dsn: dsnToString(dsn) },
    ...dynamicSamplingContext && { trace: dynamicSamplingContext }
  };
}
__name(createEventEnvelopeHeaders, "createEventEnvelopeHeaders");
function getDataCategoryByType(type) {
  return type === "replay_event" ? "replay" : type || "error";
}
__name(getDataCategoryByType, "getDataCategoryByType");
function isBrowserBundle() {
  return typeof __SENTRY_BROWSER_BUNDLE__ !== "undefined" && !!__SENTRY_BROWSER_BUNDLE__;
}
__name(isBrowserBundle, "isBrowserBundle");
function isNodeEnv() {
  return !isBrowserBundle() && Object.prototype.toString.call(typeof process !== "undefined" ? process : 0) === "[object process]";
}
__name(isNodeEnv, "isNodeEnv");
function isBrowser() {
  return typeof window !== "undefined" && (!isNodeEnv() || isElectronNodeRenderer());
}
__name(isBrowser, "isBrowser");
function isElectronNodeRenderer() {
  return GLOBAL_OBJ.process?.type === "renderer";
}
__name(isElectronNodeRenderer, "isElectronNodeRenderer");
function createStreamedSpanEnvelope(serializedSpans, dsc, client) {
  const options = client.getOptions();
  const dsn = client.getDsn();
  const tunnel = options.tunnel;
  const sdk = getSdkMetadataForEnvelopeHeader(options._metadata);
  return createEnvelope({
    sent_at: new Date(safeDateNow()).toISOString(),
    ...dscHasRequiredProps(dsc) && { trace: dsc },
    ...sdk && { sdk },
    ...!!tunnel && dsn && { dsn: dsnToString(dsn) }
  }, [createSpanContainerItem(serializedSpans, client)]);
}
__name(createStreamedSpanEnvelope, "createStreamedSpanEnvelope");
function createSpanContainerItem(serializedSpans, client) {
  const inferSetting = client.getDataCollectionOptions().userInfo ? "auto" : "never";
  return [{
    type: "span",
    item_count: serializedSpans.length,
    content_type: "application/vnd.sentry.items.span.v2+json"
  }, {
    version: 2,
    ingest_settings: isBrowser() ? {
      infer_ip: inferSetting,
      infer_user_agent: inferSetting
    } : void 0,
    items: serializedSpans
  }];
}
__name(createSpanContainerItem, "createSpanContainerItem");
function dscHasRequiredProps(dsc) {
  return !!dsc.trace_id && !!dsc.public_key;
}
__name(dscHasRequiredProps, "dscHasRequiredProps");
function estimateSerializedSpanSizeInBytes(span) {
  let weight = 156;
  weight += span.name.length * 2;
  weight += estimateTypedAttributesSizeInBytes(span.attributes);
  if (span.links && span.links.length > 0) {
    const attributes = span.links[0]?.attributes;
    const linkWeight = 100 + (attributes ? estimateTypedAttributesSizeInBytes(attributes) : 0);
    weight += linkWeight * span.links.length;
  }
  return weight;
}
__name(estimateSerializedSpanSizeInBytes, "estimateSerializedSpanSizeInBytes");
var MAX_SPANS_PER_ENVELOPE = 1e3;
var MAX_TRACE_WEIGHT_IN_BYTES = 5e6;
var SpanBuffer = class {
  static {
    __name(this, "SpanBuffer");
  }
  constructor(client, options) {
    this._traceBuckets = /* @__PURE__ */ new Map();
    this._client = client;
    const { maxSpanLimit, flushInterval, maxTraceWeightInBytes } = options ?? {};
    this._maxSpanLimit = maxSpanLimit && maxSpanLimit > 0 && maxSpanLimit <= MAX_SPANS_PER_ENVELOPE ? maxSpanLimit : MAX_SPANS_PER_ENVELOPE;
    this._flushInterval = flushInterval && flushInterval > 0 ? flushInterval : 5e3;
    this._maxTraceWeight = maxTraceWeightInBytes && maxTraceWeightInBytes > 0 ? maxTraceWeightInBytes : MAX_TRACE_WEIGHT_IN_BYTES;
    this._client.on("flush", () => {
      this.drain();
    });
    this._client.on("close", () => {
      this._traceBuckets.forEach((bucket) => {
        clearTimeout(bucket.timeout);
      });
      this._traceBuckets.clear();
    });
  }
  /**
  * Add a span to the buffer.
  */
  add(spanJSON) {
    const traceId = spanJSON.trace_id;
    let bucket = this._traceBuckets.get(traceId);
    if (!bucket) {
      bucket = {
        spans: /* @__PURE__ */ new Set(),
        size: 0,
        timeout: safeUnref(setTimeout(() => {
          this.flush(traceId);
        }, this._flushInterval))
      };
      this._traceBuckets.set(traceId, bucket);
    }
    bucket.spans.add(spanJSON);
    bucket.size += estimateSerializedSpanSizeInBytes(spanJSON);
    if (bucket.spans.size >= this._maxSpanLimit || bucket.size >= this._maxTraceWeight) this.flush(traceId);
  }
  /**
  * Drain and flush all buffered traces.
  */
  drain() {
    if (!this._traceBuckets.size) return;
    DEBUG_BUILD && debug.log(`Flushing span tree map with ${this._traceBuckets.size} traces`);
    this._traceBuckets.forEach((_, traceId) => {
      this.flush(traceId);
    });
  }
  /**
  * Flush spans of a specific trace.
  * In contrast to {@link SpanBuffer.drain}, this method does not flush all traces, but only the one with the given traceId.
  */
  flush(traceId) {
    const bucket = this._traceBuckets.get(traceId);
    if (!bucket) return;
    if (!bucket.spans.size) {
      this._removeTrace(traceId);
      return;
    }
    const spans = Array.from(bucket.spans);
    const segmentSpan = spans[0]?._segmentSpan;
    if (!segmentSpan) {
      DEBUG_BUILD && debug.warn("No segment span reference found on span JSON, cannot compute DSC");
      this._removeTrace(traceId);
      return;
    }
    const dsc = getDynamicSamplingContextFromSpan(segmentSpan);
    freezeDscOnSpan(segmentSpan, dsc);
    const currentSegmentNames = /* @__PURE__ */ new Map();
    const getCurrentSegmentName = /* @__PURE__ */ __name((span) => {
      let name = currentSegmentNames.get(span);
      if (name === void 0) {
        name = spanToJSON(span).name;
        currentSegmentNames.set(span, name);
      }
      return name;
    }, "getCurrentSegmentName");
    const cleanedSpans = spans.map((spanJSON) => {
      const { _segmentSpan, _segmentNameAtCapture, ...cleanSpanJSON } = spanJSON;
      refreshSegmentName(cleanSpanJSON, _segmentNameAtCapture, () => getCurrentSegmentName(_segmentSpan));
      return cleanSpanJSON;
    });
    const envelope = createStreamedSpanEnvelope(cleanedSpans, dsc, this._client);
    DEBUG_BUILD && debug.log(`Sending span envelope for trace ${traceId} with ${cleanedSpans.length} spans`);
    this._client.sendEnvelope(envelope).then(null, (reason) => {
      DEBUG_BUILD && debug.error("Error while sending streamed span envelope:", reason);
    });
    this._removeTrace(traceId);
  }
  _removeTrace(traceId) {
    const bucket = this._traceBuckets.get(traceId);
    if (bucket) clearTimeout(bucket.timeout);
    this._traceBuckets.delete(traceId);
  }
};
function refreshSegmentName(spanJSON, segmentNameAtCapture, getCurrentSegmentName) {
  const segmentNameAttribute = spanJSON.attributes[ug];
  if (segmentNameAtCapture === void 0 || segmentNameAttribute?.value !== segmentNameAtCapture) return;
  const currentSegmentName = getCurrentSegmentName();
  if (currentSegmentName !== segmentNameAtCapture) spanJSON.attributes[ug] = {
    ...segmentNameAttribute,
    value: currentSegmentName
  };
}
__name(refreshSegmentName, "refreshSegmentName");
var INTEGRATION_NAME = "SpanStreaming";
var spanStreamingIntegration = /* @__PURE__ */ defineIntegration((options = {}) => {
  const flushOnSegmentEnd = options.flushOnSegmentEnd ?? true;
  return {
    name: INTEGRATION_NAME,
    setup(client) {
      if (!hasSpanStreamingEnabled(client)) {
        DEBUG_BUILD && debug.log(`[SpanStreaming] \`traceLifecycle\` is "static", skipping setup.`);
        return;
      }
      const buffer = new SpanBuffer(client);
      client.on("afterSpanEnd", (span) => {
        if (!spanIsSampled(span)) return;
        buffer.add(captureSpan(span, client));
      });
      client.on("flushTraceSpans", (traceId) => {
        buffer.flush(traceId);
      });
      if (flushOnSegmentEnd) client.on("afterSegmentSpanEnd", (segmentSpan) => {
        const traceId = segmentSpan.spanContext().traceId;
        safeUnref(setTimeout(() => {
          buffer.flush(traceId);
        }, 500));
      });
    }
  };
});
function handleCallbackErrors(fn2, onError, onFinally = () => {
}, onSuccess = () => {
}) {
  let maybePromiseResult;
  try {
    maybePromiseResult = fn2();
  } catch (e) {
    onError(e);
    onFinally();
    throw e;
  }
  return maybeHandlePromiseRejection(maybePromiseResult, onError, onFinally, onSuccess);
}
__name(handleCallbackErrors, "handleCallbackErrors");
function maybeHandlePromiseRejection(value, onError, onFinally, onSuccess) {
  if (isThenable(value)) return chainAndCopyPromiseLike(value, (result) => {
    onFinally();
    onSuccess(result);
  }, (err) => {
    onError(err);
    onFinally();
  });
  onFinally();
  onSuccess(value);
  return value;
}
__name(maybeHandlePromiseRejection, "maybeHandlePromiseRejection");
var escapedSpanTraceContexts = /* @__PURE__ */ new WeakMap();
function toWeakMapKey(error2) {
  return isPrimitive(error2) ? void 0 : error2;
}
__name(toWeakMapKey, "toWeakMapKey");
function recordEscapedErrorSpan(error2, span) {
  const key = toWeakMapKey(error2);
  if (!key || !spanIsSampled(span) || escapedSpanTraceContexts.has(key)) return;
  escapedSpanTraceContexts.set(key, spanToTraceContext(span));
}
__name(recordEscapedErrorSpan, "recordEscapedErrorSpan");
function applyEscapedErrorSpanToEvent(event, hint, scope) {
  const key = toWeakMapKey(hint.originalException);
  const traceContext = key && escapedSpanTraceContexts.get(key);
  if (!traceContext) return;
  const eventTraceContext = event.contexts?.trace;
  if ((eventTraceContext?.trace_id ?? (scope && getTraceContextFromScope(scope).trace_id)) !== traceContext.trace_id) return;
  event.contexts = {
    ...event.contexts,
    trace: {
      ...eventTraceContext,
      ...traceContext
    }
  };
}
__name(applyEscapedErrorSpanToEvent, "applyEscapedErrorSpanToEvent");
function logSpanStart(span) {
  if (!DEBUG_BUILD) return;
  const { description = "< unknown name >", op = "< unknown op >", parent_span_id: parentSpanId } = spanToStaticSpanJSON(span);
  const { spanId } = span.spanContext();
  const sampled = spanIsSampled(span);
  const rootSpan = getRootSpan(span);
  const isRootSpan = rootSpan === span;
  const header = `[Tracing] Starting ${sampled ? "sampled" : "unsampled"} ${isRootSpan ? "root " : ""}span`;
  const infoParts = [
    `op: ${op}`,
    `name: ${description}`,
    `ID: ${spanId}`
  ];
  if (parentSpanId) infoParts.push(`parent ID: ${parentSpanId}`);
  if (!isRootSpan) {
    const { op: op2, description: description2 } = spanToStaticSpanJSON(rootSpan);
    infoParts.push(`root ID: ${rootSpan.spanContext().spanId}`);
    if (op2) infoParts.push(`root op: ${op2}`);
    if (description2) infoParts.push(`root description: ${description2}`);
  }
  debug.log(`${header}
  ${infoParts.join("\n  ")}`);
}
__name(logSpanStart, "logSpanStart");
function logSpanEnd(span) {
  if (!DEBUG_BUILD) return;
  const { description = "< unknown name >", op = "< unknown op >" } = spanToStaticSpanJSON(span);
  const { spanId } = span.spanContext();
  const msg = `[Tracing] Finishing "${op}" ${getRootSpan(span) === span ? "root " : ""}span "${description}" with ID ${spanId}`;
  debug.log(msg);
}
__name(logSpanEnd, "logSpanEnd");
function sampleSpan(options, samplingContext, sampleRand) {
  if (!hasSpansEnabled(options)) return [false];
  const resolved = resolveSampleRate(options, samplingContext);
  if (!resolved) return [
    false,
    void 0,
    void 0,
    "callback_error"
  ];
  const [sampleRate, localSampleRateWasApplied] = resolved;
  const parsedSampleRate = parseSampleRate(sampleRate);
  if (parsedSampleRate === void 0) {
    DEBUG_BUILD && debug.warn(`[Tracing] Discarding root span because of invalid sample rate. Sample rate must be a boolean or a number between 0 and 1. Got ${JSON.stringify(sampleRate)} of type ${JSON.stringify(typeof sampleRate)}.`);
    return [false];
  }
  if (!parsedSampleRate) {
    DEBUG_BUILD && debug.log(`[Tracing] Discarding transaction because ${typeof options.tracesSampler === "function" ? "tracesSampler returned 0 or false" : "a negative sampling decision was inherited or tracesSampleRate is set to 0"}`);
    return [
      false,
      parsedSampleRate,
      localSampleRateWasApplied
    ];
  }
  const shouldSample = sampleRand < parsedSampleRate;
  if (!shouldSample) DEBUG_BUILD && debug.log(`[Tracing] Discarding transaction because it's not included in the random sample (sampling rate = ${Number(sampleRate)})`);
  return [
    shouldSample,
    parsedSampleRate,
    localSampleRateWasApplied
  ];
}
__name(sampleSpan, "sampleSpan");
function resolveSampleRate(options, samplingContext) {
  const { tracesSampler, tracesSampleRate } = options;
  if (typeof tracesSampler === "function") {
    const samplerResult = safeCallback(DEBUG_BUILD ? "The `tracesSampler` callback threw an error, falling back to the parent sampling decision or `tracesSampleRate`:" : "", () => [tracesSampler({
      ...samplingContext,
      inheritOrSampleWith: /* @__PURE__ */ __name((fallbackSampleRate) => {
        if (typeof samplingContext.parentSampleRate === "number") return samplingContext.parentSampleRate;
        if (typeof samplingContext.parentSampled === "boolean") return Number(samplingContext.parentSampled);
        return fallbackSampleRate;
      }, "inheritOrSampleWith")
    }), true], () => void 0);
    if (samplerResult) return samplerResult;
  }
  if (samplingContext.parentSampled !== void 0) return [samplingContext.parentSampled];
  if (typeof tracesSampleRate !== "undefined") return [tracesSampleRate, true];
}
__name(resolveSampleRate, "resolveSampleRate");
function timedEventsToMeasurements(events) {
  if (!events || events.length === 0) return;
  const measurements = {};
  events.forEach((event) => {
    const attributes = event.attributes || {};
    const unit = attributes[SEMANTIC_ATTRIBUTE_SENTRY_MEASUREMENT_UNIT];
    const value = attributes[SEMANTIC_ATTRIBUTE_SENTRY_MEASUREMENT_VALUE];
    if (typeof unit === "string" && typeof value === "number") measurements[event.name] = {
      value,
      unit
    };
  });
  return measurements;
}
__name(timedEventsToMeasurements, "timedEventsToMeasurements");
function getSegmentSpanCaptureStrategy() {
  return getSentryCarrier(getMainCarrier()).segmentSpanCaptureStrategy;
}
__name(getSegmentSpanCaptureStrategy, "getSegmentSpanCaptureStrategy");
var MAX_SPAN_COUNT = 1e3;
var SentrySpan = class {
  static {
    __name(this, "SentrySpan");
  }
  /**
  * You should never call the constructor manually, always use `Sentry.startSpan()`
  * or other span methods.
  * @internal
  * @hideconstructor
  * @hidden
  */
  constructor(spanContext = {}) {
    this._traceId = spanContext.traceId || generateTraceId();
    this._spanId = spanContext.spanId || generateSpanId();
    if (spanContext.startTimestamp) this._startTime = spanContext.startTimestamp;
    else {
      this._startTime = timestampInSeconds();
      this._startPerformanceNow = safePerformanceNow();
    }
    this._links = spanContext.links;
    this._attributes = {};
    this.setAttributes({
      [Wb]: "manual",
      [Vb]: spanContext.op,
      ...spanContext.attributes
    });
    this._name = spanContext.name;
    if (spanContext.parentSpanId) this._parentSpanId = spanContext.parentSpanId;
    if ("sampled" in spanContext) this._sampled = spanContext.sampled;
    this._events = [];
    this._isStandaloneSpan = spanContext.isStandalone;
  }
  /** @inheritDoc */
  addLink(link) {
    if (this._frozen) return this;
    if (this._links) this._links.push(link);
    else this._links = [link];
    return this;
  }
  /** @inheritDoc */
  addLinks(links) {
    if (this._frozen) return this;
    if (this._links) this._links.push(...links);
    else this._links = links;
    return this;
  }
  /**
  * This should generally not be used,
  * but it is needed for being compliant with the OTEL Span interface.
  *
  * @hidden
  * @internal
  */
  recordException(_exception, _time) {
  }
  /** @inheritdoc */
  spanContext() {
    const { _spanId: spanId, _traceId: traceId, _sampled: sampled } = this;
    return {
      spanId,
      traceId,
      traceFlags: sampled ? 1 : 0
    };
  }
  /** @inheritdoc */
  setAttribute(key, value) {
    if (this._frozen) return this;
    if (key === mg && value !== void 0 && !spanIsSegment(this)) {
      DEBUG_BUILD && debug.warn("[Tracing] Ignoring name source on a child span: this attribute is only valid on the root span.");
      return this;
    }
    if (value === void 0) delete this._attributes[key];
    else this._attributes[key] = value;
    return this;
  }
  /** @inheritdoc */
  setAttributes(attributes) {
    Object.keys(attributes).forEach((key) => this.setAttribute(key, attributes[key]));
    return this;
  }
  /**
  * This should generally not be used,
  * but we need it for browser tracing where we want to adjust the start time afterwards.
  * USE THIS WITH CAUTION!
  *
  * @hidden
  * @internal
  */
  updateStartTime(timeInput) {
    if (this._frozen) return;
    this._startTime = timeInputToSeconds(this, timeInput);
    this._startPerformanceNow = void 0;
  }
  /**
  * @inheritDoc
  */
  setStatus(value) {
    if (this._frozen) return this;
    this._status = value;
    return this;
  }
  /**
  * @inheritDoc
  */
  updateName(name) {
    if (this._frozen) return this;
    this._name = name;
    INTERNAL_setSegmentNameSourceIfSegment(this, "custom");
    return this;
  }
  /** @inheritdoc */
  end(endTimestamp) {
    if (this._endTime) return;
    this._endTime = endTimestamp == null ? this._getEndTimeFromDuration() : timeInputToSeconds(this, endTimestamp);
    logSpanEnd(this);
    this._onSpanEnded();
    this._frozen = spanIsTracerProviderSpan(this);
  }
  /**
  * Get JSON representation of this span.
  *
  * @hidden
  * @internal This method is purely for internal purposes and should not be used outside
  * of SDK code. If you need to get a JSON representation of a span,
  * use `spanToJSON(span)` instead.
  */
  getStaticSpanJSON() {
    return {
      data: this._attributes,
      description: this._name,
      op: this._attributes[Vb],
      parent_span_id: this._parentSpanId,
      span_id: this._spanId,
      start_timestamp: this._startTime,
      status: getStatusMessage(this._status),
      timestamp: this._endTime,
      trace_id: this._traceId,
      origin: this._attributes[Wb],
      profile_id: this._attributes[Xb],
      exclusive_time: this._attributes[_b],
      measurements: timedEventsToMeasurements(this._events),
      links: convertSpanLinksForEnvelope(this._links)
    };
  }
  /**
  * Get {@link StreamedSpanJSON} representation of this span.
  *
  * @hidden
  * @internal This method is purely for internal purposes and should not be used outside
  * of SDK code. If you need to get a JSON representation of a span,
  * use `spanToJSON(span)` instead.
  */
  getSpanJSON() {
    return {
      name: this._name ?? "",
      span_id: this._spanId,
      trace_id: this._traceId,
      parent_span_id: this._parentSpanId,
      start_timestamp: this._startTime,
      end_timestamp: this._endTime,
      is_segment: spanIsSegment(this),
      status: getSimpleStatus(this._status),
      attributes: addStatusMessageAttribute(this._attributes, this._status),
      links: getStreamedSpanLinks(this._links)
    };
  }
  /** @inheritdoc */
  isRecording() {
    return !this._endTime && !!this._sampled;
  }
  /**
  * @inheritdoc
  */
  addEvent(name, attributesOrStartTime, startTime) {
    if (this._frozen) return this;
    DEBUG_BUILD && debug.log("[Tracing] Adding an event to span:", name);
    const time = isSpanTimeInput(attributesOrStartTime) ? attributesOrStartTime : startTime || void 0;
    const attributes = isSpanTimeInput(attributesOrStartTime) ? {} : attributesOrStartTime || {};
    const event = {
      name,
      time: timeInputToSeconds(this, time),
      attributes
    };
    this._events.push(event);
    return this;
  }
  /**
  * Whether this span is sent on its own (as a v2 streamed span) rather than as part of a
  * transaction. Used internally; see `_isStandaloneSpan`.
  * @internal
  */
  isStandaloneSpan() {
    return !!this._isStandaloneSpan;
  }
  /**
  * Returns the start time plus the `performance.now()` time since the span started.
  *
  * This way, the duration is correct even if the time origin was corrected while the span was running (e.g. after the
  * device slept), and it can never be negative.
  */
  _getEndTimeFromDuration() {
    const performanceNow = safePerformanceNow();
    if (this._startPerformanceNow == null || performanceNow == null) return timestampInSeconds();
    return this._startTime + (performanceNow - this._startPerformanceNow) / 1e3;
  }
  /** Emit `spanEnd` when the span is ended. */
  _onSpanEnded() {
    const client = getClient();
    client?.emit("spanEnd", this);
    if (this._isStandaloneSpan) {
      if (!client) return;
      if (this._sampled) {
        sendStandaloneSpan(this, client);
        return;
      }
      DEBUG_BUILD && debug.log("[Tracing] Discarding standalone span because its trace was not chosen to be sampled.");
      return;
    }
    client?.emit("afterSpanEnd", this);
    const rootSpan = getRootSpan(this);
    if (rootSpan !== this) {
      const strategy2 = getSegmentSpanCaptureStrategy();
      if (strategy2) {
        const scope2 = getCapturedScopesOnSpan(this).scope || getCurrentScope();
        strategy2.onChildSpanEnded(this, rootSpan, (options) => this._convertSpanToTransaction(options), scope2);
      }
      return;
    }
    if (client && hasSpanStreamingEnabled(client)) {
      client.emit("afterSegmentSpanEnd", this);
      return;
    }
    const scope = getCapturedScopesOnSpan(this).scope || getCurrentScope();
    const strategy = getSegmentSpanCaptureStrategy();
    if (strategy) strategy.onSegmentSpanEnded((options) => this._convertSpanToTransaction(options), scope);
    else {
      const transactionEvent = this._convertSpanToTransaction();
      if (transactionEvent) scope.captureEvent(transactionEvent);
    }
  }
  /**
  * Finish the transaction & prepare the event to send to Sentry.
  */
  _convertSpanToTransaction(options = {}) {
    if (!isFullFinishedSpan(spanToStaticSpanJSON(this))) return;
    if (!this._name) {
      DEBUG_BUILD && debug.warn("Transaction has no name, falling back to `<unlabeled transaction>`.");
      this._name = "<unlabeled transaction>";
    }
    const { scope: capturedSpanScope, isolationScope: capturedSpanIsolationScope } = getCapturedScopesOnSpan(this);
    const normalizedRequest = capturedSpanScope?.getScopeData().sdkProcessingMetadata?.normalizedRequest;
    if (this._sampled !== true) return;
    options.onSpanCaptured?.(this);
    const spans = [];
    let droppedUnfinishedSpanCount = 0;
    for (const descendant of getSpanDescendants(this)) {
      if (descendant === this || isStandaloneSpan(descendant) || options.isSpanAlreadyCaptured?.(descendant)) continue;
      const spanJSON = spanToStaticSpanJSON(descendant);
      if (!isFullFinishedSpan(spanJSON)) {
        if (!options.onSpanCaptured) droppedUnfinishedSpanCount++;
        continue;
      }
      options.onSpanCaptured?.(descendant);
      spans.push(spanJSON);
    }
    const client = capturedSpanScope?.getClient() || getClient();
    if (droppedUnfinishedSpanCount) client?.recordDroppedEvent("invalid", "span", droppedUnfinishedSpanCount);
    if (spans.length > MAX_SPAN_COUNT) client?.recordDroppedEvent("buffer_overflow", "span", spans.length - MAX_SPAN_COUNT);
    const source = this._attributes[mg];
    delete this._attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
    let hasGenAiSpans = false;
    spans.forEach((span) => {
      delete span.data[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
      if (span.op?.startsWith("gen_ai.")) hasGenAiSpans = true;
    });
    const transaction = {
      contexts: { trace: spanToTransactionTraceContext(this) },
      spans: spans.length > MAX_SPAN_COUNT ? spans.sort((a, b2) => a.start_timestamp - b2.start_timestamp).slice(0, MAX_SPAN_COUNT) : spans,
      start_timestamp: this._startTime,
      timestamp: this._endTime,
      transaction: this._name,
      type: "transaction",
      sdkProcessingMetadata: {
        capturedSpanScope,
        capturedSpanIsolationScope,
        dynamicSamplingContext: getDynamicSamplingContextFromSpan(this),
        hasGenAiSpans
      },
      request: normalizedRequest,
      ...source && { transaction_info: { source } }
    };
    const measurements = timedEventsToMeasurements(this._events);
    if (measurements && Object.keys(measurements).length) {
      DEBUG_BUILD && debug.log("[Measurements] Adding measurements to transaction event", JSON.stringify(measurements, void 0, 2));
      transaction.measurements = measurements;
    }
    return transaction;
  }
};
function timeInputToSeconds(span, input) {
  return spanIsTracerProviderSpan(span) ? otelTimeInputToSeconds(input) : spanTimeInputToSeconds(input);
}
__name(timeInputToSeconds, "timeInputToSeconds");
function isSpanTimeInput(value) {
  return value && typeof value === "number" || value instanceof Date || Array.isArray(value);
}
__name(isSpanTimeInput, "isSpanTimeInput");
function isFullFinishedSpan(input) {
  return !!input.start_timestamp && !!input.timestamp && !!input.span_id && !!input.trace_id;
}
__name(isFullFinishedSpan, "isFullFinishedSpan");
function isStandaloneSpan(span) {
  return span instanceof SentrySpan && span.isStandaloneSpan();
}
__name(isStandaloneSpan, "isStandaloneSpan");
function sendStandaloneSpan(span, client) {
  const { beforeSendSpan, traceLifecycle } = client.getOptions();
  if (traceLifecycle === "static" && isStaticBeforeSendSpanCallback(beforeSendSpan)) {
    const serializedSpan2 = captureStandaloneSpanWithStaticCallback(span, client, beforeSendSpan);
    const dsc2 = getDynamicSamplingContextFromSpan(span);
    client.sendEnvelope(createStreamedSpanEnvelope([serializedSpan2], dsc2, client));
    return;
  }
  const { _segmentSpan, _segmentNameAtCapture, ...serializedSpan } = captureSpan(span, client);
  const dsc = getDynamicSamplingContextFromSpan(_segmentSpan);
  client.sendEnvelope(createStreamedSpanEnvelope([serializedSpan], dsc, client));
}
__name(sendStandaloneSpan, "sendStandaloneSpan");
function startSpan$1(options, callback) {
  const spanArguments = parseSentrySpanArguments(options);
  const { forceTransaction, parentSpan: customParentSpan, scope: customScope } = options;
  return withForkedScopeAndParentSpan(customScope?.clone(), customParentSpan, () => {
    const scope = getCurrentScope();
    const parentSpan = getParentSpan(customScope ?? scope, customParentSpan);
    const client = getClient();
    const activeSpan = options.onlyIfParent && !parentSpan ? startMissingRequiredParentSpan(scope, client) : createChildOrRootSpan({
      parentSpan,
      spanArguments,
      forceTransaction,
      scope
    });
    return runCallback(activeSpan, !spanIsIgnored(activeSpan) || !parentSpan, () => callback(activeSpan), () => activeSpan.end());
  });
}
__name(startSpan$1, "startSpan$1");
function startSpanManual$1(options, callback) {
  const spanArguments = parseSentrySpanArguments(options);
  const { forceTransaction, parentSpan: customParentSpan, scope: customScope } = options;
  return withForkedScopeAndParentSpan(customScope?.clone(), customParentSpan, () => {
    const scope = getCurrentScope();
    const parentSpan = getParentSpan(customScope ?? scope, customParentSpan);
    const activeSpan = options.onlyIfParent && !parentSpan ? startMissingRequiredParentSpan(scope, getClient()) : createChildOrRootSpan({
      parentSpan,
      spanArguments,
      forceTransaction,
      scope
    });
    return runCallback(activeSpan, !spanIsIgnored(activeSpan) || !parentSpan, () => callback(activeSpan, () => activeSpan.end()));
  });
}
__name(startSpanManual$1, "startSpanManual$1");
function startInactiveSpan$1(options) {
  const spanArguments = parseSentrySpanArguments(options);
  const { forceTransaction, parentSpan: customParentSpan, scope: customScope } = options;
  return (customScope ? (callback) => withScope(customScope, callback) : customParentSpan !== void 0 ? (callback) => withActiveSpan(customParentSpan, callback) : (callback) => callback())(() => {
    const scope = getCurrentScope();
    const parentSpan = getParentSpan(customScope ?? scope, customParentSpan);
    const client = getClient();
    if (options.onlyIfParent && !parentSpan) return startMissingRequiredParentSpan(scope, client);
    return createChildOrRootSpan({
      parentSpan,
      spanArguments,
      forceTransaction,
      scope
    });
  });
}
__name(startInactiveSpan$1, "startInactiveSpan$1");
var continueTrace = /* @__PURE__ */ __name((options, callback) => {
  const acs = getAsyncContextStrategy(getMainCarrier());
  if (acs.continueTrace) return acs.continueTrace(options, callback);
  const { sentryTrace, baggage } = options;
  const client = getClient();
  const incomingDsc = baggageHeaderToDynamicSamplingContext(baggage);
  if (client && !shouldContinueTrace(client, incomingDsc?.org_id)) return startNewTrace(callback);
  return withScope((scope) => {
    const propagationContext = propagationContextFromHeaders(sentryTrace, baggage);
    scope.setPropagationContext(propagationContext);
    return withActiveSpan(null, callback);
  });
}, "continueTrace");
function withActiveSpan(span, callback) {
  const activeSpan = span && getSpanOrUnignoredParent(span);
  const acs = getAcs();
  if (acs.withActiveSpan) return acs.withActiveSpan(activeSpan, callback);
  return withScope((scope) => {
    _setSpanForScope(scope, activeSpan || void 0);
    return callback(scope);
  });
}
__name(withActiveSpan, "withActiveSpan");
function suppressTracing(callback) {
  const acs = getAcs();
  if (acs.suppressTracing) return acs.suppressTracing(callback);
  return withScope((scope) => {
    scope.setSDKProcessingMetadata({ [SUPPRESS_TRACING_KEY]: true });
    return callback();
  });
}
__name(suppressTracing, "suppressTracing");
function isTracingSuppressed(scope = getCurrentScope()) {
  const acs = getAcs();
  if (acs.isTracingSuppressed) return acs.isTracingSuppressed(scope);
  return scope.getScopeData().sdkProcessingMetadata[SUPPRESS_TRACING_KEY] === true;
}
__name(isTracingSuppressed, "isTracingSuppressed");
function startNewTrace(callback) {
  const acs = getAcs();
  if (acs.startNewTrace) return acs.startNewTrace(callback);
  return withActiveSpan(null, () => {
    return withScope((scope) => {
      scope.setPropagationContext({
        traceId: generateTraceId(),
        sampleRand: safeMathRandom()
      });
      DEBUG_BUILD && debug.log(`Starting a new trace with id ${scope.getPropagationContext().traceId}`);
      return callback();
    });
  });
}
__name(startNewTrace, "startNewTrace");
function startMissingRequiredParentSpan(scope, client) {
  client?.recordDroppedEvent("no_parent_span", "span");
  const span = new SentryNonRecordingSpan({
    dropReason: "no_parent_span",
    traceId: scope.getPropagationContext().traceId
  });
  setCapturedScopesOnSpan(span, scope, getIsolationScope());
  return span;
}
__name(startMissingRequiredParentSpan, "startMissingRequiredParentSpan");
var IGNORED_SPAN_PARENT_FIELD = "_sentryIgnoredSpanParent";
function getSpanOrUnignoredParent(span) {
  return span[IGNORED_SPAN_PARENT_FIELD] || span;
}
__name(getSpanOrUnignoredParent, "getSpanOrUnignoredParent");
function createChildOrRootSpan({ parentSpan: resolvedParentSpan, spanArguments, forceTransaction, scope: currentScope }) {
  const isolationScope = getIsolationScope();
  const spanScope = {
    scope: currentScope,
    parentSpan: resolvedParentSpan
  };
  getClient()?.emit("prepareSpanScope", spanScope);
  const { scope, parentSpan } = spanScope;
  if (!hasSpansEnabled()) {
    const scopePropagationContext = scope.getPropagationContext();
    const span2 = new SentryNonRecordingSpan({ traceId: parentSpan ? parentSpan.spanContext().traceId : scopePropagationContext.traceId });
    if (parentSpan && !forceTransaction) addChildSpanToSpan(parentSpan, span2);
    setCapturedScopesOnSpan(span2, scope, isolationScope);
    return span2;
  }
  const client = getClient();
  if (_shouldIgnoreStreamedSpan(client, spanArguments)) {
    if (!isTracingSuppressed(scope)) client?.recordDroppedEvent("ignored", "span");
    const ignoredSpan = new SentryNonRecordingSpan({
      dropReason: "ignored",
      traceId: parentSpan?.spanContext().traceId ?? scope.getPropagationContext().traceId
    });
    if (parentSpan && !forceTransaction) {
      addChildSpanToSpan(parentSpan, ignoredSpan);
      addNonEnumerableProperty(ignoredSpan, IGNORED_SPAN_PARENT_FIELD, parentSpan);
    }
    setCapturedScopesOnSpan(ignoredSpan, scope, isolationScope);
    return ignoredSpan;
  }
  let span;
  if (parentSpan && !forceTransaction) {
    span = _startChildSpan(parentSpan, scope, spanArguments, isolationScope);
    addChildSpanToSpan(parentSpan, span);
  } else if (parentSpan) {
    const dsc = getDynamicSamplingContextFromSpan(parentSpan);
    const { traceId, spanId: parentSpanId } = parentSpan.spanContext();
    const parentSampled = spanIsSampled(parentSpan);
    span = _startRootSpan({
      traceId,
      parentSpanId,
      ...spanArguments
    }, scope, isolationScope, parentSampled);
    freezeDscOnSpan(span, dsc);
  } else {
    const { traceId, dsc, parentSpanId, sampled: parentSampled } = scope.getPropagationContext();
    span = _startRootSpan({
      traceId,
      parentSpanId,
      ...spanArguments
    }, scope, isolationScope, parentSampled);
    if (dsc) freezeDscOnSpan(span, dsc);
  }
  logSpanStart(span);
  return span;
}
__name(createChildOrRootSpan, "createChildOrRootSpan");
function parseSentrySpanArguments(options) {
  const initialCtx = {
    isStandalone: options.experimental?.standalone,
    ...options
  };
  if (options.op) initialCtx.attributes = {
    [Vb]: options.op,
    ...options.attributes
  };
  if (options.startTime) {
    const ctx = { ...initialCtx };
    ctx.startTimestamp = spanTimeInputToSeconds(options.startTime);
    delete ctx.startTime;
    return ctx;
  }
  return initialCtx;
}
__name(parseSentrySpanArguments, "parseSentrySpanArguments");
function getAcs() {
  return getAsyncContextStrategy(getMainCarrier());
}
__name(getAcs, "getAcs");
function _startRootSpan(spanArguments, scope, isolationScope, parentSampled) {
  const client = getClient();
  const options = client?.getOptions() || {};
  const { name = "" } = spanArguments;
  const mutableSpanSamplingData = {
    spanAttributes: { ...spanArguments.attributes },
    spanName: name,
    parentSampled
  };
  client?.emit("beforeSampling", mutableSpanSamplingData, { decision: false });
  const finalParentSampled = mutableSpanSamplingData.parentSampled ?? parentSampled;
  const finalAttributes = mutableSpanSamplingData.spanAttributes;
  const currentPropagationContext = scope.getPropagationContext();
  const _isTracingSuppressed = isTracingSuppressed(scope);
  const [sampled, sampleRate, localSampleRateWasApplied, dropReason] = _isTracingSuppressed ? [false] : sampleSpan(options, {
    name,
    parentSampled: finalParentSampled,
    attributes: finalAttributes,
    normalizedRequest: isolationScope.getScopeData().sdkProcessingMetadata.normalizedRequest,
    parentSampleRate: parseSampleRate(currentPropagationContext.dsc?.sample_rate)
  }, currentPropagationContext.sampleRand);
  const rootSpan = new SentrySpan({
    ...spanArguments,
    attributes: {
      [mg]: "custom",
      [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: sampleRate !== void 0 && localSampleRateWasApplied ? sampleRate : void 0,
      ...finalAttributes
    },
    sampled
  });
  if (!sampled && client && !_isTracingSuppressed) {
    DEBUG_BUILD && debug.log("[Tracing] Discarding root span because its trace was not chosen to be sampled.");
    const outcomeReason = dropReason || "sample_rate";
    if (!hasSpanStreamingEnabled(client) && !spanArguments.isStandalone) client.recordDroppedEvent(outcomeReason, "transaction");
    client.recordDroppedEvent(outcomeReason, "span");
  }
  setCapturedScopesOnSpan(rootSpan, scope, isolationScope);
  if (client) client.emit("spanStart", rootSpan);
  return rootSpan;
}
__name(_startRootSpan, "_startRootSpan");
function _startChildSpan(parentSpan, scope, spanArguments, isolationScope) {
  const { spanId, traceId } = parentSpan.spanContext();
  const _isTracingSuppressed = isTracingSuppressed(scope);
  const sampled = _isTracingSuppressed ? false : spanIsSampled(parentSpan);
  const childSpan = sampled ? new SentrySpan({
    ...spanArguments,
    parentSpanId: spanId,
    traceId,
    sampled
  }) : new SentryNonRecordingSpan({ traceId });
  addChildSpanToSpan(parentSpan, childSpan);
  setCapturedScopesOnSpan(childSpan, scope, isolationScope);
  const client = getClient();
  if (!client) return childSpan;
  if (spanIsNonRecordingSpan(childSpan)) {
    if (spanIsNonRecordingSpan(parentSpan) && parentSpan.dropReason) {
      childSpan.dropReason = parentSpan.dropReason;
      client.recordDroppedEvent(parentSpan.dropReason, "span");
    } else if (!_isTracingSuppressed) {
      childSpan.dropReason = "sample_rate";
      client.recordDroppedEvent("sample_rate", "span");
    }
  }
  client.emit("spanStart", childSpan);
  return childSpan;
}
__name(_startChildSpan, "_startChildSpan");
function getParentSpan(scope, customParentSpan) {
  if (customParentSpan) return getSpanOrUnignoredParent(customParentSpan);
  if (customParentSpan === null) return;
  const span = getActiveSpan(scope);
  if (!span) return;
  const client = getClient();
  if ((client ? client.getOptions() : {}).parentSpanIsAlwaysRootSpan) return getRootSpan(span);
  return getSpanOrUnignoredParent(span);
}
__name(getParentSpan, "getParentSpan");
function withForkedScopeAndParentSpan(scope, parentSpan, callback) {
  if (parentSpan === void 0) return withScope(scope, callback);
  return scope ? withScope(scope, () => withActiveSpan(parentSpan, callback)) : withActiveSpan(parentSpan, callback);
}
__name(withForkedScopeAndParentSpan, "withForkedScopeAndParentSpan");
function _shouldIgnoreStreamedSpan(client, spanArguments) {
  const ignoreSpans = client?.getOptions().ignoreSpans;
  if (!client || !hasSpanStreamingEnabled(client) || !ignoreSpans?.length) return false;
  return shouldIgnoreSpan({
    description: spanArguments.name || "",
    op: spanArguments.attributes?.[Vb] || spanArguments.op,
    attributes: spanArguments.attributes
  }, ignoreSpans);
}
__name(_shouldIgnoreStreamedSpan, "_shouldIgnoreStreamedSpan");
function spanIsIgnored(span) {
  return spanIsNonRecordingSpan(span) && span.dropReason === "ignored";
}
__name(spanIsIgnored, "spanIsIgnored");
function runCallback(span, makeSpanActive, callback, finallyCallback) {
  return (makeSpanActive ? (callback2) => {
    return withActiveSpan(span, () => {
      const scope = getCurrentScope();
      const creationScope = getCapturedScopesOnSpan(span).scope;
      if (creationScope) scope.setPropagationContext(creationScope.getPropagationContext());
      setCapturedScopesOnSpan(span, scope, getIsolationScope());
      return callback2();
    });
  } : (callback2) => callback2())(() => handleCallbackErrors(() => callback(), (error2) => {
    recordEscapedErrorSpan(error2, span);
    const { status } = spanToStaticSpanJSON(span);
    if (span.isRecording() && status === "ok") span.setStatus({
      code: 2,
      message: "internal_error"
    });
  }, finallyCallback));
}
__name(runCallback, "runCallback");
var FILTERED_VALUE = "[Filtered]";
var SENSITIVE_KEY_SNIPPETS = [
  "auth",
  "token",
  "secret",
  "session",
  "password",
  "passwd",
  "pwd",
  "key",
  "jwt",
  "bearer",
  "sso",
  "saml",
  "csrf",
  "xsrf",
  "credentials",
  "sid",
  "identity",
  "set-cookie",
  "cookie"
];
var SENSITIVE_COOKIE_NAME_SNIPPETS = [
  ".sid",
  "sessid",
  "remember",
  "oidc",
  "pkce",
  "nonce",
  "__secure-",
  "__host-",
  "awsalb",
  "awselb",
  "akamai",
  "__stripe",
  "cognito",
  "firebase",
  "supabase",
  "sb-",
  "mfa",
  "2fa"
];
var SENSITIVE_HEADER_NAME_SNIPPETS = ["x-void-email"];
function isSensitiveKey(lower, denySnippets) {
  return denySnippets.some((snippet) => lower.includes(snippet));
}
__name(isSensitiveKey, "isSensitiveKey");
function shouldFilterDataKey(key, behavior, additionalDenyTerms) {
  if (behavior === false) return true;
  const lowerKey = key.toLowerCase();
  if (isSensitiveKey(lowerKey, additionalDenyTerms != null ? [...SENSITIVE_KEY_SNIPPETS, ...additionalDenyTerms] : SENSITIVE_KEY_SNIPPETS)) return true;
  if (behavior === true) return false;
  const matchesConfiguredTerm = ("deny" in behavior ? behavior.deny : behavior.allow).some((term) => lowerKey.includes(term.toLowerCase()));
  return "deny" in behavior ? matchesConfiguredTerm : !matchesConfiguredTerm;
}
__name(shouldFilterDataKey, "shouldFilterDataKey");
function filterKeyValueData(data, behavior, additionalDenyTerms) {
  if (behavior === false) return {};
  const result = {};
  for (const [key, value] of Object.entries(data)) result[key] = shouldFilterDataKey(key, behavior, additionalDenyTerms) ? FILTERED_VALUE : value;
  return result;
}
__name(filterKeyValueData, "filterKeyValueData");
var STATE_PENDING = 0;
var STATE_RESOLVED = 1;
var STATE_REJECTED = 2;
function resolvedSyncPromise(value) {
  return new SyncPromise((resolve) => {
    resolve(value);
  });
}
__name(resolvedSyncPromise, "resolvedSyncPromise");
function rejectedSyncPromise(reason) {
  return new SyncPromise((_, reject) => {
    reject(reason);
  });
}
__name(rejectedSyncPromise, "rejectedSyncPromise");
var SyncPromise = class SyncPromise2 {
  static {
    __name(this, "SyncPromise");
  }
  constructor(executor) {
    this._state = STATE_PENDING;
    this._handlers = [];
    this._runExecutor(executor);
  }
  /** @inheritdoc */
  then(onfulfilled, onrejected) {
    return new SyncPromise2((resolve, reject) => {
      this._handlers.push([
        false,
        (result) => {
          if (!onfulfilled) resolve(result);
          else try {
            resolve(onfulfilled(result));
          } catch (e) {
            reject(e);
          }
        },
        (reason) => {
          if (!onrejected) reject(reason);
          else try {
            resolve(onrejected(reason));
          } catch (e) {
            reject(e);
          }
        }
      ]);
      this._executeHandlers();
    });
  }
  /** @inheritdoc */
  catch(onrejected) {
    return this.then((val) => val, onrejected);
  }
  /** @inheritdoc */
  finally(onfinally) {
    return new SyncPromise2((resolve, reject) => {
      let val;
      let isRejected;
      return this.then((value) => {
        isRejected = false;
        val = value;
        if (onfinally) onfinally();
      }, (reason) => {
        isRejected = true;
        val = reason;
        if (onfinally) onfinally();
      }).then(() => {
        if (isRejected) {
          reject(val);
          return;
        }
        resolve(val);
      });
    });
  }
  /** Excute the resolve/reject handlers. */
  _executeHandlers() {
    if (this._state === STATE_PENDING) return;
    const cachedHandlers = this._handlers.slice();
    this._handlers = [];
    cachedHandlers.forEach((handler) => {
      if (handler[0]) return;
      if (this._state === STATE_RESOLVED) handler[1](this._value);
      if (this._state === STATE_REJECTED) handler[2](this._value);
      handler[0] = true;
    });
  }
  /** Run the executor for the SyncPromise. */
  _runExecutor(executor) {
    const setResult = /* @__PURE__ */ __name((state, value) => {
      if (this._state !== STATE_PENDING) return;
      if (isThenable(value)) {
        value.then(resolve, reject);
        return;
      }
      this._state = state;
      this._value = value;
      this._executeHandlers();
    }, "setResult");
    const resolve = /* @__PURE__ */ __name((value) => {
      setResult(STATE_RESOLVED, value);
    }, "resolve");
    const reject = /* @__PURE__ */ __name((reason) => {
      setResult(STATE_REJECTED, reason);
    }, "reject");
    try {
      executor(resolve, reject);
    } catch (e) {
      reject(e);
    }
  }
};
function notifyEventProcessors(processors, event, hint, index = 0, onDrop) {
  try {
    const result = _notifyEventProcessors(event, hint, processors, index, onDrop);
    return isThenable(result) ? result : resolvedSyncPromise(result);
  } catch (error2) {
    return rejectedSyncPromise(error2);
  }
}
__name(notifyEventProcessors, "notifyEventProcessors");
function _notifyEventProcessors(event, hint, processors, index, onDrop) {
  const processor = processors[index];
  if (!event || !processor) return event;
  const processorName = `Event processor "${processor.id || "?"}"`;
  let callbackError = false;
  const result = safeCallback(DEBUG_BUILD ? `${processorName} threw an error, dropping event:` : "", () => processor({ ...event }, hint), () => {
    callbackError = true;
    return null;
  });
  DEBUG_BUILD && result === null && debug.log(`${processorName} dropped event`);
  if (isThenable(result)) return result.then((final) => {
    if (!final) {
      onDrop?.(callbackError ? "callback_error" : "event_processor");
      return null;
    }
    return _notifyEventProcessors(final, hint, processors, index + 1, onDrop);
  });
  if (!result) {
    onDrop?.(callbackError ? "callback_error" : "event_processor");
    return null;
  }
  return _notifyEventProcessors(result, hint, processors, index + 1, onDrop);
}
__name(_notifyEventProcessors, "_notifyEventProcessors");
var parsedStackResults;
var lastSentryKeysCount;
var lastNativeKeysCount;
var cachedFilenameDebugIds;
function getFilenameToDebugIdMap(stackParser) {
  const sentryDebugIdMap = GLOBAL_OBJ._sentryDebugIds;
  const nativeDebugIdMap = GLOBAL_OBJ._debugIds;
  if (!sentryDebugIdMap && !nativeDebugIdMap) return {};
  const sentryDebugIdKeys = sentryDebugIdMap ? Object.keys(sentryDebugIdMap) : [];
  const nativeDebugIdKeys = nativeDebugIdMap ? Object.keys(nativeDebugIdMap) : [];
  if (cachedFilenameDebugIds && sentryDebugIdKeys.length === lastSentryKeysCount && nativeDebugIdKeys.length === lastNativeKeysCount) return cachedFilenameDebugIds;
  lastSentryKeysCount = sentryDebugIdKeys.length;
  lastNativeKeysCount = nativeDebugIdKeys.length;
  cachedFilenameDebugIds = {};
  if (!parsedStackResults) parsedStackResults = {};
  const processDebugIds = /* @__PURE__ */ __name((debugIdKeys, debugIdMap) => {
    for (const key of debugIdKeys) {
      const debugId = debugIdMap[key];
      const result = parsedStackResults?.[key];
      if (result && cachedFilenameDebugIds && debugId) {
        cachedFilenameDebugIds[result[0]] = debugId;
        if (parsedStackResults) parsedStackResults[key] = [result[0], debugId];
      } else if (debugId) {
        const parsedStack = stackParser(key);
        for (let i = parsedStack.length - 1; i >= 0; i--) {
          const filename = parsedStack[i]?.filename;
          if (filename && cachedFilenameDebugIds && parsedStackResults) {
            cachedFilenameDebugIds[filename] = debugId;
            parsedStackResults[key] = [filename, debugId];
            break;
          }
        }
      }
    }
  }, "processDebugIds");
  if (sentryDebugIdMap) processDebugIds(sentryDebugIdKeys, sentryDebugIdMap);
  if (nativeDebugIdMap) processDebugIds(nativeDebugIdKeys, nativeDebugIdMap);
  return cachedFilenameDebugIds;
}
__name(getFilenameToDebugIdMap, "getFilenameToDebugIdMap");
function isInternalException(hint) {
  return hint.data?.__sentry__ === true;
}
__name(isInternalException, "isInternalException");
function getPossibleEventMessages(event) {
  const possibleMessages = [];
  if (event.message) possibleMessages.push(event.message);
  try {
    const lastException = event.exception.values[event.exception.values.length - 1];
    if (lastException?.value) {
      possibleMessages.push(lastException.value);
      if (lastException.type) possibleMessages.push(`${lastException.type}: ${lastException.value}`);
    }
  } catch {
  }
  return possibleMessages;
}
__name(getPossibleEventMessages, "getPossibleEventMessages");
function prepareEvent(options, event, hint, scope, client, isolationScope) {
  const { normalizeDepth = 3, normalizeMaxBreadth = 1e3 } = options;
  const prepared = {
    ...event,
    event_id: event.event_id || hint.event_id || uuid4(),
    timestamp: event.timestamp || dateTimestampInSeconds()
  };
  const integrations = hint.integrations || options.integrations.map((i) => i.name);
  applyClientOptions(prepared, options);
  applyIntegrationsMetadata(prepared, integrations);
  if (client) client.emit("applyFrameMetadata", event);
  if (event.type === void 0) applyDebugIds(prepared, options.stackParser);
  const finalScope = getFinalScope(scope, hint.captureContext);
  if (hint.mechanism) addExceptionMechanismToCapturedException(prepared, hint.mechanism);
  const clientEventProcessors = client ? client.getEventProcessors() : [];
  const data = getCombinedScopeData(isolationScope, finalScope);
  const attachments = [...hint.attachments || [], ...data.attachments];
  if (attachments.length) hint.attachments = attachments;
  applyScopeDataToEvent(prepared, data);
  const span = getActiveSpan(finalScope);
  if (span) applySpanToEvent(prepared, span);
  applyEscapedErrorSpanToEvent(prepared, hint, finalScope);
  const eventProcessors = [...clientEventProcessors, ...data.eventProcessors];
  const isTransaction = event.type === "transaction";
  const spanCountBeforeProcessing = event.spans?.length || 0;
  return (isInternalException(hint) ? resolvedSyncPromise(prepared) : notifyEventProcessors(eventProcessors, prepared, hint, 0, (reason) => {
    if (!client) return;
    client.recordDroppedEvent(reason, getDataCategoryByType(event.type));
    if (isTransaction) client.recordDroppedEvent(reason, "span", 1 + spanCountBeforeProcessing);
  })).then((evt) => {
    if (!evt) return null;
    if (isTransaction && client) {
      const droppedSpanCount = spanCountBeforeProcessing - (evt.spans?.length || 0);
      if (droppedSpanCount > 0) client.recordDroppedEvent("event_processor", "span", droppedSpanCount);
    }
    applyDebugMeta(evt);
    if (typeof normalizeDepth === "number" && normalizeDepth > 0) return normalizeEvent(evt, normalizeDepth, normalizeMaxBreadth);
    return evt;
  });
}
__name(prepareEvent, "prepareEvent");
function applyClientOptions(event, options) {
  const { environment, release, dist, maxValueLength } = options;
  event.environment = event.environment || environment || "production";
  if (!event.release && release) event.release = release;
  if (!event.dist && dist) event.dist = dist;
  const request = event.request;
  if (request?.url && maxValueLength) request.url = truncate(request.url, maxValueLength);
  if (maxValueLength) event.exception?.values?.forEach((exception) => {
    if (exception.value) exception.value = truncate(exception.value, maxValueLength);
  });
}
__name(applyClientOptions, "applyClientOptions");
function applyDebugIds(event, stackParser) {
  const filenameDebugIdMap = getFilenameToDebugIdMap(stackParser);
  event.exception?.values?.forEach((exception) => {
    exception.stacktrace?.frames?.forEach((frame) => {
      if (frame.filename) frame.debug_id = filenameDebugIdMap[frame.filename];
    });
  });
}
__name(applyDebugIds, "applyDebugIds");
function applyDebugMeta(event) {
  const filenameDebugIdMap = {};
  event.exception?.values?.forEach((exception) => {
    exception.stacktrace?.frames?.forEach((frame) => {
      if (frame.debug_id) {
        if (frame.abs_path) filenameDebugIdMap[frame.abs_path] = frame.debug_id;
        else if (frame.filename) filenameDebugIdMap[frame.filename] = frame.debug_id;
        delete frame.debug_id;
      }
    });
  });
  if (Object.keys(filenameDebugIdMap).length === 0) return;
  event.debug_meta = event.debug_meta || {};
  event.debug_meta.images = event.debug_meta.images || [];
  const images = event.debug_meta.images;
  Object.entries(filenameDebugIdMap).forEach(([filename, debug_id]) => {
    images.push({
      type: "sourcemap",
      code_file: filename,
      debug_id
    });
  });
}
__name(applyDebugMeta, "applyDebugMeta");
function applyIntegrationsMetadata(event, integrationNames) {
  if (integrationNames.length > 0) {
    event.sdk = event.sdk || {};
    event.sdk.integrations = [...event.sdk.integrations || [], ...integrationNames];
  }
}
__name(applyIntegrationsMetadata, "applyIntegrationsMetadata");
function normalizeEvent(event, depth, maxBreadth) {
  if (!event) return null;
  const normalized = {
    ...event,
    ...event.breadcrumbs && { breadcrumbs: event.breadcrumbs.map((b2) => ({
      ...b2,
      ...b2.data && { data: normalize(b2.data, depth, maxBreadth) }
    })) },
    ...event.user && { user: normalize(event.user, depth, maxBreadth) },
    ...event.contexts && { contexts: normalize(event.contexts, depth, maxBreadth) },
    ...event.extra && { extra: normalize(event.extra, depth, maxBreadth) }
  };
  if (event.contexts?.trace && normalized.contexts) {
    normalized.contexts.trace = event.contexts.trace;
    if (event.contexts.trace.data) normalized.contexts.trace.data = normalize(event.contexts.trace.data, depth, maxBreadth);
  }
  if (event.spans) normalized.spans = event.spans.map((span) => {
    return {
      ...span,
      ...span.data && { data: normalize(span.data, depth, maxBreadth) }
    };
  });
  if (event.contexts?.flags && normalized.contexts) normalized.contexts.flags = normalize(event.contexts.flags, 3, maxBreadth);
  return normalized;
}
__name(normalizeEvent, "normalizeEvent");
function getFinalScope(scope, captureContext) {
  if (!captureContext) return scope;
  const finalScope = scope ? scope.clone() : new Scope();
  finalScope.update(captureContext);
  return finalScope;
}
__name(getFinalScope, "getFinalScope");
function parseEventHintOrCaptureContext(hint) {
  if (!hint) return;
  if (hintIsScopeOrFunction(hint)) return { captureContext: hint };
  if (hintIsScopeContext(hint)) return { captureContext: hint };
  return hint;
}
__name(parseEventHintOrCaptureContext, "parseEventHintOrCaptureContext");
function hintIsScopeOrFunction(hint) {
  return hint instanceof Scope || typeof hint === "function";
}
__name(hintIsScopeOrFunction, "hintIsScopeOrFunction");
var captureContextKeys = [
  "user",
  "level",
  "extra",
  "contexts",
  "tags",
  "fingerprint",
  "propagationContext"
];
function hintIsScopeContext(hint) {
  return Object.keys(hint).some((key) => captureContextKeys.includes(key));
}
__name(hintIsScopeContext, "hintIsScopeContext");
function captureException(exception, hint) {
  return getCurrentScope().captureException(exception, parseEventHintOrCaptureContext(hint));
}
__name(captureException, "captureException");
function captureMessage(message2, captureContext) {
  const level = typeof captureContext === "string" ? captureContext : void 0;
  const hint = typeof captureContext !== "string" ? { captureContext } : void 0;
  return getCurrentScope().captureMessage(message2, level, hint);
}
__name(captureMessage, "captureMessage");
async function flush(timeout) {
  const client = getClient();
  if (client) return client.flush(timeout);
  DEBUG_BUILD && debug.warn("Cannot flush events. No client defined.");
  return Promise.resolve(false);
}
__name(flush, "flush");
function isEnabled() {
  const client = getClient();
  return client?.getOptions().enabled !== false && !!client?.getTransport();
}
__name(isEnabled, "isEnabled");
function getTraceData(options = {}) {
  const client = options.client || getClient();
  if (!isEnabled() || !client) return {};
  const acs = getAsyncContextStrategy(getMainCarrier());
  if (acs.getTraceData) return acs.getTraceData(options);
  const scope = options.scope || getCurrentScope();
  const span = options.span || getActiveSpan();
  const isTwpPlaceholder = spanIsNonRecordingSpan(span) && !hasSpansEnabled(client.getOptions());
  if (!span && hasExternalPropagationContext()) return {};
  const sentryTrace = span && !isTwpPlaceholder ? spanToTraceHeader(span) : scopeToTraceHeader(scope);
  const baggage = dynamicSamplingContextToSentryBaggageHeader(span ? getDynamicSamplingContextFromSpan(span) : getDynamicSamplingContextFromScope(client, scope));
  if (!TRACEPARENT_REGEXP.test(sentryTrace)) {
    DEBUG_BUILD && debug.warn("Invalid sentry-trace data. Cannot generate trace data");
    return {};
  }
  const traceData = {
    "sentry-trace": sentryTrace,
    baggage
  };
  if (options.propagateTraceparent) traceData.traceparent = span && !isTwpPlaceholder ? spanToTraceparentHeader(span) : scopeToTraceparentHeader(scope);
  return traceData;
}
__name(getTraceData, "getTraceData");
function scopeToTraceHeader(scope) {
  const { traceId, sampled, propagationSpanId } = scope.getPropagationContext();
  return generateSentryTraceHeader(traceId, propagationSpanId, sampled);
}
__name(scopeToTraceHeader, "scopeToTraceHeader");
function scopeToTraceparentHeader(scope) {
  const { traceId, sampled, propagationSpanId } = scope.getPropagationContext();
  return generateTraceparentHeader(traceId, propagationSpanId, sampled);
}
__name(scopeToTraceparentHeader, "scopeToTraceparentHeader");

// ../../node_modules/@sentry/conventions/dist/op.mjs
var S = "browser.unload_event";
var d = "browser.redirect";
var l = "browser.dom_content_loaded_event";
var D = "browser.load_event";
var L = "browser.connect";
var p = "browser.tls_ssl";
var P = "browser.cache";
var m = "browser.dns";
var M = "browser.request";
var b = "browser.response";
var _e = "db";
var re = "db.query";
var Te = "cache.get";
var ie = "cache.put";
var Ie = "cache.remove";
var oe = "gen_ai.chat";
var se = "gen_ai.embeddings";
var le = "gen_ai.decide";
var De = "gen_ai.extract";
var Be = "function";
var Ve = "queue.publish";
var He = "queue.process";
var RE = "object.get";
var tE = "object.head";
var TE = "object.put";
var IE = "object.delete";
var aE = "object.list";
var AE = "object.upload_part";
var uE = "object.multipart_upload.abort";
var UE = "object.multipart_upload.create";
var oE = "object.multipart_upload.complete";
var CE = "http.client";
var NE = "http.server";
var sE = "websocket";
var SE = "rpc";

// ../../node_modules/@sentry/core/build/esm/chunks/fetch.js
var HTTP_SPAN_NAME_FALLBACK = "HTTP";
var CACHE_OPERATION_NAMES = {
  [Te]: "get",
  [ie]: "put",
  [Ie]: "remove"
};
var BROWSER_NAVIGATION_TIMING_SPAN_NAMES = {
  [P]: "Cache lookup",
  [m]: "DNS lookup",
  [L]: "Connect",
  [p]: "TLS handshake",
  [d]: "Redirect",
  [M]: "Request",
  [b]: "Response",
  [S]: "Unload event",
  [l]: "DOMContentLoaded event",
  [D]: "Load event"
};
function _enhanceEventWithSdkInfo(event, newSdkInfo) {
  if (!newSdkInfo) return event;
  const eventSdkInfo = event.sdk || {};
  event.sdk = {
    ...eventSdkInfo,
    name: eventSdkInfo.name || newSdkInfo.name,
    version: eventSdkInfo.version || newSdkInfo.version,
    integrations: [...event.sdk?.integrations || [], ...newSdkInfo.integrations || []],
    packages: [...event.sdk?.packages || [], ...newSdkInfo.packages || []],
    settings: event.sdk?.settings || newSdkInfo.settings ? {
      ...event.sdk?.settings,
      ...newSdkInfo.settings
    } : void 0
  };
  return event;
}
__name(_enhanceEventWithSdkInfo, "_enhanceEventWithSdkInfo");
function createSessionEnvelope(session, dsn, metadata, tunnel) {
  const sdkInfo = getSdkMetadataForEnvelopeHeader(metadata);
  const envelopeHeaders = {
    sent_at: new Date(safeDateNow()).toISOString(),
    ...sdkInfo && { sdk: sdkInfo },
    ...!!tunnel && dsn && { dsn: dsnToString(dsn) }
  };
  const envelopeItem = "aggregates" in session ? [{ type: "sessions" }, session] : [{ type: "session" }, session.toJSON()];
  return createEnvelope(envelopeHeaders, [envelopeItem]);
}
__name(createSessionEnvelope, "createSessionEnvelope");
function createEventEnvelope(event, dsn, metadata, tunnel) {
  const sdkInfo = getSdkMetadataForEnvelopeHeader(metadata);
  const eventType = event.type && event.type !== "replay_event" ? event.type : "event";
  _enhanceEventWithSdkInfo(event, metadata?.sdk);
  const envelopeHeaders = createEventEnvelopeHeaders(event, sdkInfo, tunnel, dsn);
  delete event.sdkProcessingMetadata;
  return createEnvelope(envelopeHeaders, [[{ type: eventType }, event]]);
}
__name(createEventEnvelope, "createEventEnvelope");
function getBaseApiEndpoint(dsn) {
  const protocol = dsn.protocol ? `${dsn.protocol}:` : "";
  const port = dsn.port ? `:${dsn.port}` : "";
  return `${protocol}//${dsn.host}${port}${dsn.path ? `/${dsn.path}` : ""}/api/`;
}
__name(getBaseApiEndpoint, "getBaseApiEndpoint");
function _getIngestEndpoint(dsn) {
  return `${getBaseApiEndpoint(dsn)}${dsn.projectId}/envelope/`;
}
__name(_getIngestEndpoint, "_getIngestEndpoint");
function _encodedAuth(dsn, sdkInfo) {
  const params = { sentry_version: "7" };
  if (dsn.publicKey) params.sentry_key = dsn.publicKey;
  if (sdkInfo) params.sentry_client = `${sdkInfo.name}/${sdkInfo.version}`;
  return new URLSearchParams(params).toString();
}
__name(_encodedAuth, "_encodedAuth");
function getEnvelopeEndpointWithUrlEncodedAuth(dsn, tunnel, sdkInfo) {
  return tunnel ? tunnel : `${_getIngestEndpoint(dsn)}?${_encodedAuth(dsn, sdkInfo)}`;
}
__name(getEnvelopeEndpointWithUrlEncodedAuth, "getEnvelopeEndpointWithUrlEncodedAuth");
function extractGenAiSpansFromEvent(event, client) {
  if (event.type !== "transaction" || !event.spans?.length || !event.sdkProcessingMetadata?.hasGenAiSpans || hasSpanStreamingEnabled(client)) return;
  const genAiSpans = [];
  const remainingSpans = [];
  for (const span of event.spans) if (span.op?.startsWith("gen_ai.")) genAiSpans.push(spanJsonToSerializedStreamedSpan(span));
  else remainingSpans.push(span);
  if (genAiSpans.length === 0) return;
  event.spans = remainingSpans;
  return createSpanContainerItem(genAiSpans, client);
}
__name(extractGenAiSpansFromEvent, "extractGenAiSpansFromEvent");
var SENTRY_BUFFER_FULL_ERROR = /* @__PURE__ */ Symbol.for("SentryBufferFullError");
function makePromiseBuffer(limit = 100) {
  const buffer = /* @__PURE__ */ new Set();
  function isReady() {
    return buffer.size < limit;
  }
  __name(isReady, "isReady");
  function remove(task) {
    buffer.delete(task);
  }
  __name(remove, "remove");
  function add(taskProducer) {
    if (!isReady()) return rejectedSyncPromise(SENTRY_BUFFER_FULL_ERROR);
    const task = taskProducer();
    buffer.add(task);
    task.then(() => remove(task), () => remove(task));
    return task;
  }
  __name(add, "add");
  function drain(timeout) {
    if (!buffer.size) return resolvedSyncPromise(true);
    const drainPromise = Promise.allSettled(Array.from(buffer)).then(() => true);
    if (!timeout) return drainPromise;
    const promises = [drainPromise, new Promise((resolve) => safeUnref(setTimeout(() => resolve(false), timeout)))];
    return Promise.race(promises);
  }
  __name(drain, "drain");
  return {
    get $() {
      return Array.from(buffer);
    },
    add,
    drain
  };
}
__name(makePromiseBuffer, "makePromiseBuffer");
var DEFAULT_RETRY_AFTER = 6e4;
function parseRetryAfterHeader(header, now = safeDateNow()) {
  const headerDelay = parseInt(`${header}`, 10);
  if (!isNaN(headerDelay)) return headerDelay * 1e3;
  const headerDate = Date.parse(`${header}`);
  if (!isNaN(headerDate)) return headerDate - now;
  return DEFAULT_RETRY_AFTER;
}
__name(parseRetryAfterHeader, "parseRetryAfterHeader");
function disabledUntil(limits, dataCategory) {
  return Math.max(limits[dataCategory] || 0, limits.all || 0);
}
__name(disabledUntil, "disabledUntil");
function isRateLimited(limits, dataCategory, now = safeDateNow()) {
  return disabledUntil(limits, dataCategory) > now;
}
__name(isRateLimited, "isRateLimited");
function updateRateLimits(limits, response, now = safeDateNow()) {
  const updatedRateLimits = { ...limits };
  forEachRateLimit(response, now, (category, until) => {
    updatedRateLimits[category] = Math.max(updatedRateLimits[category] || 0, until);
  });
  return updatedRateLimits;
}
__name(updateRateLimits, "updateRateLimits");
function forEachRateLimit({ statusCode, headers }, now, extendRateLimit) {
  const rateLimitHeader = headers?.["x-sentry-rate-limits"];
  const retryAfterHeader = headers?.["retry-after"];
  if (rateLimitHeader)
    for (const limit of rateLimitHeader.trim().split(",")) {
      const [retryAfter, categories, , , namespaces] = limit.split(":", 5);
      const headerDelay = parseInt(retryAfter, 10);
      const delay = (!isNaN(headerDelay) ? headerDelay : 60) * 1e3;
      if (!categories) extendRateLimit("all", now + delay);
      else for (const category of categories.split(";")) if (category === "metric_bucket") {
        if (!namespaces || namespaces.split(";").includes("custom")) extendRateLimit(category, now + delay);
      } else extendRateLimit(category, now + delay);
    }
  else if (retryAfterHeader) extendRateLimit("all", now + parseRetryAfterHeader(retryAfterHeader, now));
  else if (statusCode === 429) extendRateLimit("all", now + 6e4);
}
__name(forEachRateLimit, "forEachRateLimit");
function createTransport(options, makeRequest, buffer = makePromiseBuffer(options.bufferSize || 64)) {
  let rateLimits = {};
  const flush2 = /* @__PURE__ */ __name((timeout) => buffer.drain(timeout), "flush");
  function recordItemLoss(reason, [headers, payload], type) {
    const dataCategory = envelopeItemTypeToDataCategory(type);
    if (type === "transaction") options.recordDroppedEvent(reason, "span", (payload.spans?.length ?? 0) + 1);
    options.recordDroppedEvent(reason, dataCategory, typeof headers.item_count === "number" ? headers.item_count : 1);
  }
  __name(recordItemLoss, "recordItemLoss");
  function send2(envelope) {
    const filteredEnvelopeItems = [];
    forEachEnvelopeItem(envelope, (item, type) => {
      if (isRateLimited(rateLimits, envelopeItemTypeToDataCategory(type))) recordItemLoss("ratelimit_backoff", item, type);
      else filteredEnvelopeItems.push(item);
    });
    if (filteredEnvelopeItems.length === 0) return Promise.resolve({});
    const filteredEnvelope = createEnvelope(envelope[0], filteredEnvelopeItems);
    const recordEnvelopeLoss = /* @__PURE__ */ __name((reason) => {
      if (envelopeContainsItemType(filteredEnvelope, ["client_report"])) {
        DEBUG_BUILD && debug.warn(`Dropping client report. Will not send outcomes (reason: ${reason}).`);
        return;
      }
      forEachEnvelopeItem(filteredEnvelope, (item, type) => {
        recordItemLoss(reason, item, type);
      });
    }, "recordEnvelopeLoss");
    const requestTask = /* @__PURE__ */ __name(() => makeRequest({ body: serializeEnvelope(filteredEnvelope) }).then((response) => {
      rateLimits = updateRateLimits(rateLimits, response);
      if (response.statusCode === 413) {
        DEBUG_BUILD && debug.error("Sentry responded with status code 413. Envelope was discarded due to exceeding size limits.");
        recordEnvelopeLoss("send_error");
        return response;
      }
      if (DEBUG_BUILD && response.statusCode !== void 0 && (response.statusCode < 200 || response.statusCode >= 300)) debug.warn(`Sentry responded with status code ${response.statusCode} to sent event.`);
      if (response.statusCode !== void 0 && response.statusCode >= 400 && response.statusCode !== 429) {
        recordEnvelopeLoss("send_error");
        return response;
      }
      return response;
    }, (error2) => {
      recordEnvelopeLoss("network_error");
      DEBUG_BUILD && debug.error("Encountered error running transport request:", error2);
      throw error2;
    }), "requestTask");
    return buffer.add(requestTask).then((result) => result, (error2) => {
      if (error2 === SENTRY_BUFFER_FULL_ERROR) {
        DEBUG_BUILD && debug.error("Skipped sending event because buffer is full.");
        recordEnvelopeLoss("queue_overflow");
        return Promise.resolve({});
      } else throw error2;
    });
  }
  __name(send2, "send");
  return {
    send: send2,
    flush: flush2
  };
}
__name(createTransport, "createTransport");
function createClientReportEnvelope(discarded_events, dsn, timestamp) {
  const clientReportItem = [{ type: "client_report" }, {
    timestamp: timestamp || dateTimestampInSeconds(),
    discarded_events
  }];
  return createEnvelope(dsn ? { dsn } : {}, [clientReportItem]);
}
__name(createClientReportEnvelope, "createClientReportEnvelope");
function convertTransactionEventToSpanJson(event) {
  const { trace_id, parent_span_id, span_id, status, origin, data, op, links } = event.contexts?.trace ?? {};
  return {
    data: data ?? {},
    description: event.transaction,
    op,
    parent_span_id,
    span_id: span_id ?? "",
    start_timestamp: event.start_timestamp ?? 0,
    status: status ?? "ok",
    timestamp: event.timestamp,
    trace_id: trace_id ?? "",
    origin,
    links,
    profile_id: data?.[Xb],
    exclusive_time: data?.[_b],
    measurements: event.measurements,
    is_segment: true
  };
}
__name(convertTransactionEventToSpanJson, "convertTransactionEventToSpanJson");
function convertSpanJsonToTransactionEvent(span) {
  return {
    type: "transaction",
    timestamp: span.timestamp,
    start_timestamp: span.start_timestamp,
    transaction: span.description,
    contexts: { trace: {
      trace_id: span.trace_id,
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      op: span.op,
      status: span.status,
      origin: span.origin,
      links: span.links,
      data: {
        ...span.data,
        ...span.profile_id && { [Xb]: span.profile_id },
        ...span.exclusive_time && { [_b]: span.exclusive_time }
      }
    } },
    measurements: span.measurements
  };
}
__name(convertSpanJsonToTransactionEvent, "convertSpanJsonToTransactionEvent");
function maybeWarnAboutIgnoredTransactionOptions(options) {
  if (options.traceLifecycle !== "stream" || !(options.beforeSendTransaction || options.ignoreTransactions?.length)) return;
  consoleSandbox(() => {
    console.warn("[Sentry] `beforeSendTransaction` and `ignoreTransactions` are ignored with `traceLifecycle: 'stream'` (enabled by default). Use `beforeSendSpan` and `ignoreSpans` instead, or set `traceLifecycle: 'static'`.");
  });
}
__name(maybeWarnAboutIgnoredTransactionOptions, "maybeWarnAboutIgnoredTransactionOptions");
var DEFAULTS = {
  userInfo: true,
  cookies: true,
  httpHeaders: {
    request: true,
    response: true
  },
  httpBodies: [
    "incomingRequest",
    "outgoingRequest",
    "incomingResponse",
    "outgoingResponse"
  ],
  urlQueryParams: true,
  graphQL: {
    document: true,
    variables: true
  },
  genAI: {
    inputs: true,
    outputs: true
  },
  mcp: {
    inputs: true,
    outputs: true
  },
  databaseQueryData: true,
  queues: true,
  stackFrameVariables: true,
  frameContextLines: 5
};
function isCollectBehavior(value) {
  return typeof value === "boolean" || "allow" in value || "deny" in value;
}
__name(isCollectBehavior, "isCollectBehavior");
function resolveHttpHeaders(httpHeaders) {
  if (httpHeaders === void 0) return { ...DEFAULTS.httpHeaders };
  if (isCollectBehavior(httpHeaders)) return {
    request: httpHeaders,
    response: httpHeaders
  };
  return {
    request: httpHeaders.request ?? DEFAULTS.httpHeaders.request,
    response: httpHeaders.response ?? DEFAULTS.httpHeaders.response
  };
}
__name(resolveHttpHeaders, "resolveHttpHeaders");
function resolveDataCollectionOptions(options) {
  const dc2 = options.dataCollection ?? {};
  return {
    userInfo: dc2.userInfo ?? DEFAULTS.userInfo,
    cookies: dc2.cookies ?? DEFAULTS.cookies,
    httpHeaders: resolveHttpHeaders(dc2.httpHeaders),
    httpBodies: dc2.httpBodies ?? DEFAULTS.httpBodies,
    urlQueryParams: dc2.urlQueryParams ?? DEFAULTS.urlQueryParams,
    graphQL: {
      document: dc2.graphQL?.document ?? DEFAULTS.graphQL.document,
      variables: dc2.graphQL?.variables ?? DEFAULTS.graphQL.variables
    },
    genAI: {
      inputs: dc2.genAI?.inputs ?? DEFAULTS.genAI.inputs,
      outputs: dc2.genAI?.outputs ?? DEFAULTS.genAI.outputs
    },
    mcp: {
      inputs: dc2.mcp?.inputs ?? DEFAULTS.mcp.inputs,
      outputs: dc2.mcp?.outputs ?? DEFAULTS.mcp.outputs
    },
    databaseQueryData: dc2.databaseQueryData ?? DEFAULTS.databaseQueryData,
    queues: dc2.queues ?? DEFAULTS.queues,
    stackFrameVariables: dc2.stackFrameVariables ?? DEFAULTS.stackFrameVariables,
    frameContextLines: dc2.frameContextLines ?? DEFAULTS.frameContextLines
  };
}
__name(resolveDataCollectionOptions, "resolveDataCollectionOptions");
var ALREADY_SEEN_ERROR = "Not capturing exception because it's already been captured.";
var MISSING_RELEASE_FOR_SESSION_ERROR = "Discarded session because of missing or non-string release";
var INTERNAL_ERROR_SYMBOL = /* @__PURE__ */ Symbol.for("SentryInternalError");
var DO_NOT_SEND_EVENT_SYMBOL = /* @__PURE__ */ Symbol.for("SentryDoNotSendEventError");
var CLOSED_CLIENT_SYMBOL = /* @__PURE__ */ Symbol.for("SentryClosedClient");
function isClientClosed(client) {
  return CLOSED_CLIENT_SYMBOL in client;
}
__name(isClientClosed, "isClientClosed");
function _makeInternalError(message2) {
  return {
    message: message2,
    [INTERNAL_ERROR_SYMBOL]: true
  };
}
__name(_makeInternalError, "_makeInternalError");
function _makeDoNotSendEventError(message2) {
  return {
    message: message2,
    [DO_NOT_SEND_EVENT_SYMBOL]: true
  };
}
__name(_makeDoNotSendEventError, "_makeDoNotSendEventError");
function _makeSampledOutError(sampleRate) {
  return _makeDoNotSendEventError(`Discarding event because it's not included in the random sample (sampling rate = ${sampleRate})`);
}
__name(_makeSampledOutError, "_makeSampledOutError");
function _isInternalError(error2) {
  return isObjectLike(error2) && INTERNAL_ERROR_SYMBOL in error2;
}
__name(_isInternalError, "_isInternalError");
function _isDoNotSendEventError(error2) {
  return isObjectLike(error2) && DO_NOT_SEND_EVENT_SYMBOL in error2;
}
__name(_isDoNotSendEventError, "_isDoNotSendEventError");
var Client = class {
  static {
    __name(this, "Client");
  }
  /**
  * Initializes this client instance.
  *
  * @param options Options for the client.
  */
  constructor(options) {
    this._options = {
      attachStacktrace: true,
      ...options,
      traceLifecycle: options.traceLifecycle === "static" ? "static" : "stream"
    };
    this._integrations = {};
    this._numProcessing = 0;
    this._outcomes = {};
    this._hooks = {};
    this._eventProcessors = [];
    this._promiseBuffer = makePromiseBuffer(options.transportOptions?.bufferSize ?? 64);
    this._dataCollection = resolveDataCollectionOptions(options);
    this._unhandledSessionStatus = "crashed";
    this._attachStacktraceIsDefault = options.attachStacktrace === void 0;
    if (options.dsn) this._dsn = makeDsn(options.dsn);
    else DEBUG_BUILD && debug.warn("No DSN provided, client will not send events.");
    const { beforeSendSpan, traceLifecycle } = this._options;
    if (DEBUG_BUILD && beforeSendSpan && isStaticBeforeSendSpanCallback(beforeSendSpan) !== (traceLifecycle === "static")) consoleSandbox(() => {
      console.warn(`Ignoring \`beforeSendSpan\`: ${traceLifecycle === "static" ? "wrap it with" : "remove"} \`Sentry.withStaticSpan\` to use it with \`traceLifecycle: "${traceLifecycle}"\`.`);
    });
    if (this._dsn) {
      const url = getEnvelopeEndpointWithUrlEncodedAuth(this._dsn, options.tunnel, options._metadata ? options._metadata.sdk : void 0);
      this._transport = safeCallback(DEBUG_BUILD ? "Failed to create the transport, client will not send events:" : "", () => options.transport({
        tunnel: this._options.tunnel,
        recordDroppedEvent: this.recordDroppedEvent.bind(this),
        ...options.transportOptions,
        url
      }), () => void 0);
    }
  }
  /**
  * Captures an exception event and sends it to Sentry.
  *
  * Unlike `captureException` exported from every SDK, this method requires that you pass it the current scope.
  */
  captureException(exception, hint, scope) {
    const eventId = uuid4();
    if (checkOrSetAlreadyCaught(exception)) {
      DEBUG_BUILD && debug.log(ALREADY_SEEN_ERROR);
      return eventId;
    }
    const hintWithEventId = {
      event_id: eventId,
      ...hint
    };
    this._process(() => this.eventFromException(exception, hintWithEventId).then((event) => this._captureEvent(event, hintWithEventId, scope)).then((res) => res), "error");
    return hintWithEventId.event_id;
  }
  /**
  * Captures a message event and sends it to Sentry.
  *
  * Unlike `captureMessage` exported from every SDK, this method requires that you pass it the current scope.
  */
  captureMessage(message2, level, hint, currentScope) {
    const hintWithEventId = {
      event_id: uuid4(),
      ...hint
    };
    const eventMessage = isParameterizedString(message2) ? message2 : String(message2);
    const isMessage = isPrimitive(message2);
    const promisedEvent = isMessage ? this.eventFromMessage(eventMessage, level, hintWithEventId).then((event) => {
      if (event.exception && this._attachStacktraceIsDefault) event.sdkProcessingMetadata = {
        ...event.sdkProcessingMetadata,
        hasDefaultSyntheticStacktrace: true
      };
      return event;
    }) : this.eventFromException(message2, hintWithEventId);
    this._process(() => promisedEvent.then((event) => this._captureEvent(event, hintWithEventId, currentScope)), isMessage ? "unknown" : "error");
    return hintWithEventId.event_id;
  }
  /**
  * Captures a manually created event and sends it to Sentry.
  *
  * Unlike `captureEvent` exported from every SDK, this method requires that you pass it the current scope.
  */
  captureEvent(event, hint, currentScope) {
    const eventId = uuid4();
    if (hint?.originalException && checkOrSetAlreadyCaught(hint.originalException)) {
      DEBUG_BUILD && debug.log(ALREADY_SEEN_ERROR);
      return eventId;
    }
    const hintWithEventId = {
      event_id: eventId,
      ...hint
    };
    const sdkProcessingMetadata = event.sdkProcessingMetadata || {};
    const capturedSpanScope = sdkProcessingMetadata.capturedSpanScope;
    const capturedSpanIsolationScope = sdkProcessingMetadata.capturedSpanIsolationScope;
    const dataCategory = getDataCategoryByType(event.type);
    this._process(() => this._captureEvent(event, hintWithEventId, capturedSpanScope || currentScope, capturedSpanIsolationScope), dataCategory);
    return hintWithEventId.event_id;
  }
  /**
  * Captures a session.
  */
  captureSession(session) {
    this.sendSession(session);
    updateSession(session, { init: false });
  }
  /**
  * Get the current Dsn.
  */
  getDsn() {
    return this._dsn;
  }
  /**
  * Get the current options.
  */
  getOptions() {
    return this._options;
  }
  /**
  * Get the resolved data collection configuration.
  */
  getDataCollectionOptions() {
    return this._dataCollection;
  }
  /**
  * Get the SDK metadata.
  * @see SdkMetadata
  */
  getSdkMetadata() {
    return this._options._metadata;
  }
  /**
  * Returns the transport that is used by the client.
  * Please note that the transport gets lazy initialized so it will only be there once the first event has been sent.
  */
  getTransport() {
    return this._transport;
  }
  /**
  * Wait for all events to be sent or the timeout to expire, whichever comes first.
  *
  * @param timeout Maximum time in ms the client should wait for events to be flushed. Omitting this parameter will
  *   cause the client to wait until all events are sent before resolving the promise.
  * @returns A promise that will resolve with `true` if all events are sent before the timeout, or `false` if there are
  * still events in the queue when the timeout is reached.
  */
  async flush(timeout) {
    const transport = this._transport;
    this.emit("flush");
    if (!transport) return true;
    const clientFinished = await this._isClientDoneProcessing(timeout);
    if (this._options.sendClientReports) this._flushOutcomes();
    const transportFlushed = await transport.flush(timeout);
    return clientFinished && transportFlushed;
  }
  /**
  * Flush the event queue and set the client to `enabled = false`. See {@link Client.flush}.
  *
  * @param {number} timeout Maximum time in ms the client should wait before shutting down. Omitting this parameter will cause
  *   the client to wait until all events are sent before disabling itself.
  * @returns {Promise<boolean>} A promise which resolves to `true` if the flush completes successfully before the timeout, or `false` if
  * it doesn't.
  */
  async close(timeout) {
    Object.defineProperty(this, CLOSED_CLIENT_SYMBOL, { value: true });
    const result = await this.flush(timeout);
    this.getOptions().enabled = false;
    this.emit("close");
    return result;
  }
  /**
  * Get all installed event processors.
  */
  getEventProcessors() {
    return this._eventProcessors;
  }
  /**
  * Adds an event processor that applies to any event processed by this client.
  */
  addEventProcessor(eventProcessor) {
    this._eventProcessors.push(eventProcessor);
  }
  /**
  * Initialize this client.
  * Call this after the client was set on a scope.
  */
  init() {
    if (this._isEnabled() || this._options.integrations.some(({ name }) => name.startsWith("Spotlight"))) {
      this._setupIntegrations();
      maybeWarnAboutIgnoredTransactionOptions(this._options);
    }
  }
  /**
  * Gets an installed integration by its name.
  *
  * @returns {Integration|undefined} The installed integration or `undefined` if no integration with that `name` was installed.
  */
  getIntegrationByName(integrationName) {
    return this._integrations[integrationName];
  }
  /**
  * Returns the names of all installed integrations.
  */
  getIntegrationNames() {
    return Object.keys(this._integrations);
  }
  /**
  * Add an integration to the client.
  * This can be used to e.g. lazy load integrations.
  * In most cases, this should not be necessary,
  * and you're better off just passing the integrations via `integrations: []` at initialization time.
  * However, if you find the need to conditionally load & add an integration, you can use `addIntegration` to do so.
  */
  addIntegration(integration) {
    const isAlreadyInstalled = this._integrations[integration.name];
    if (!isAlreadyInstalled && integration.beforeSetup) integration.beforeSetup(this);
    setupIntegration(this, integration, this._integrations);
    if (!isAlreadyInstalled) afterSetupIntegrations(this, [integration]);
  }
  /**
  * Send a fully prepared event to Sentry.
  */
  sendEvent(event, hint = {}) {
    this.emit("beforeSendEvent", event, hint);
    const genAiSpanItem = extractGenAiSpansFromEvent(event, this);
    let env = createEventEnvelope(event, this._dsn, this._options._metadata, this._options.tunnel);
    if (!isInternalException(hint)) for (const attachment of hint.attachments || []) env = addItemToEnvelope(env, createAttachmentEnvelopeItem(attachment));
    if (genAiSpanItem) env = addItemToEnvelope(env, genAiSpanItem);
    this.sendEnvelope(env).then((sendResponse) => this.emit("afterSendEvent", event, sendResponse));
  }
  /**
  * Send a session or session aggregrates to Sentry.
  */
  sendSession(session) {
    const { release: clientReleaseOption, environment: clientEnvironmentOption = DEFAULT_ENVIRONMENT } = this._options;
    if ("aggregates" in session) {
      const sessionAttrs = session.attrs || {};
      if (!sessionAttrs.release && !clientReleaseOption) {
        DEBUG_BUILD && debug.warn(MISSING_RELEASE_FOR_SESSION_ERROR);
        return;
      }
      sessionAttrs.release = sessionAttrs.release || clientReleaseOption;
      sessionAttrs.environment = sessionAttrs.environment || clientEnvironmentOption;
      session.attrs = sessionAttrs;
    } else {
      if (!session.release && !clientReleaseOption) {
        DEBUG_BUILD && debug.warn(MISSING_RELEASE_FOR_SESSION_ERROR);
        return;
      }
      session.release = session.release || clientReleaseOption;
      session.environment = session.environment || clientEnvironmentOption;
    }
    this.emit("beforeSendSession", session);
    const env = createSessionEnvelope(session, this._dsn, this._options._metadata, this._options.tunnel);
    this.sendEnvelope(env);
  }
  /**
  * Record on the client that an event got dropped (ie, an event that will not be sent to Sentry).
  */
  recordDroppedEvent(reason, category, count = 1) {
    if (this._options.sendClientReports) {
      const key = `${reason}:${category}`;
      DEBUG_BUILD && debug.log(`Recording outcome: "${key}"${count > 1 ? ` (${count} times)` : ""}`);
      this._outcomes[key] = (this._outcomes[key] || 0) + count;
    }
  }
  /**
  * Register a hook on this client.
  */
  on(hook, callback) {
    const hookCallbacks = this._hooks[hook] = this._hooks[hook] || /* @__PURE__ */ new Set();
    const uniqueCallback = /* @__PURE__ */ __name((...args) => callback(...args), "uniqueCallback");
    hookCallbacks.add(uniqueCallback);
    return () => {
      hookCallbacks.delete(uniqueCallback);
    };
  }
  /**
  * Emit a hook that was previously registered via `on()`.
  */
  emit(hook, ...rest) {
    const callbacks = this._hooks[hook];
    if (callbacks) callbacks.forEach((callback) => callback(...rest));
  }
  /**
  * Send an envelope to Sentry.
  */
  async sendEnvelope(envelope) {
    this.emit("beforeEnvelope", envelope);
    if (this._isEnabled() && this._transport) try {
      const result = await this._transport.send(envelope);
      this.emit("afterEnvelope", envelope);
      return result;
    } catch (reason) {
      DEBUG_BUILD && debug.error("Error while sending envelope:", reason);
      return {};
    }
    DEBUG_BUILD && debug.error("Transport disabled");
    return {};
  }
  /**
  * Register a cleanup function to be called when the client is disposed.
  * This is useful for integrations that need to clean up global state.
  *
  * NOTE: This is a no-op in the base `Client` class. Subclasses like `ServerRuntimeClient`
  * override this method to actually register and execute cleanup callbacks.
  */
  registerCleanup(callback) {
  }
  /**
  * Disposes of the client and releases all resources.
  *
  * Subclasses should override this method to clean up their own resources, including invoking
  * any callbacks registered via {@link Client.registerCleanup}. The base implementation is a
  * no-op and does NOT execute registered cleanup callbacks.
  *
  * After calling dispose(), the client should not be used anymore.
  */
  dispose() {
  }
  /** Setup integrations for this client. */
  _setupIntegrations() {
    const { integrations } = this._options;
    this._integrations = setupIntegrations(this, integrations);
    afterSetupIntegrations(this, integrations);
  }
  /**
  * Updates the sessions that an error counts towards. Runs after event processors and `beforeSend` kept the error,
  * also when sampling drops it: sampling only saves quota, so the error must still count.
  */
  _updateSessions(event, currentScope, isolationScope) {
    const session = currentScope.getSession() || isolationScope.getSession();
    if (session) this._updateSessionFromEvent(session, event);
  }
  /**
  * Whether an error can still change a session that {@link Client._updateSessions} updates.
  *
  * Event processing can still make the error fatal (e.g. the scope level), so any error can change an `ok` session.
  */
  _canErrorChangeSessions(_event, _hint, currentScope, isolationScope) {
    return (currentScope.getSession() || isolationScope.getSession())?.status === "ok";
  }
  /**
  * Counts a sampled-out error in sessions if the filters keep it, because sampling only saves quota.
  * Records the outcome of the error.
  */
  _countSampledOutError(event, hint, currentScope, isolationScope) {
    if (!this._canErrorChangeSessions(event, hint, currentScope, isolationScope)) {
      this.recordDroppedEvent("sample_rate", "error");
      return resolvedSyncPromise();
    }
    return this._applyFilters(event, hint, currentScope, isolationScope).then((processedEvent) => {
      this._updateSessions(processedEvent, currentScope, isolationScope);
      this.recordDroppedEvent("sample_rate", "error");
    });
  }
  /** Updates existing session based on the provided event */
  _updateSessionFromEvent(session, event) {
    let unhandled = event.level === "fatal";
    let errored = false;
    const exceptions = event.exception?.values;
    if (exceptions) {
      errored = true;
      unhandled = false;
      for (const ex of exceptions) if (ex.mechanism?.handled === false) {
        unhandled = true;
        break;
      }
    }
    const sessionNonTerminal = session.status === "ok";
    if (sessionNonTerminal && session.errors === 0 || sessionNonTerminal && unhandled) {
      updateSession(session, {
        ...unhandled && { status: this._unhandledSessionStatus },
        errors: session.errors || Number(errored || unhandled)
      });
      this.captureSession(session);
    }
  }
  /**
  * Determine if the client is finished processing. Returns a promise because it will wait `timeout` ms before saying
  * "no" (resolving to `false`) in order to give the client a chance to potentially finish first.
  *
  * @param timeout The time, in ms, after which to resolve to `false` if the client is still busy. Passing `0` (or not
  * passing anything) will make the promise wait as long as it takes for processing to finish before resolving to
  * `true`.
  * @returns A promise which will resolve to `true` if processing is already done or finishes before the timeout, and
  * `false` otherwise
  */
  async _isClientDoneProcessing(timeout) {
    let ticked = 0;
    while (!timeout || ticked < timeout) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (!this._numProcessing) return true;
      ticked++;
    }
    return false;
  }
  /** Determines whether this SDK is enabled and a transport is present. */
  _isEnabled() {
    return this.getOptions().enabled !== false && this._transport !== void 0;
  }
  /**
  * Adds common information to events.
  *
  * The information includes release and environment from `options`,
  * breadcrumbs and context (extra, tags and user) from the scope.
  *
  * Information that is already present in the event is never overwritten. For
  * nested objects, such as the context, keys are merged.
  *
  * @param event The original event.
  * @param hint May contain additional information about the original exception.
  * @param currentScope A scope containing event metadata.
  * @returns A new event with more information.
  */
  _prepareEvent(event, hint, currentScope, isolationScope) {
    const options = this.getOptions();
    const integrations = this.getIntegrationNames();
    if (!hint.integrations && integrations.length) hint.integrations = integrations;
    this.emit("preprocessEvent", event, hint);
    if (!event.type) isolationScope.setLastEventId(event.event_id || hint.event_id);
    return prepareEvent(options, event, hint, currentScope, this, isolationScope).then((evt) => {
      if (evt === null) return evt;
      this.emit("postprocessEvent", evt, hint);
      evt.contexts = {
        trace: {
          ...evt.contexts?.trace,
          ...getTraceContextFromScope(currentScope)
        },
        ...evt.contexts
      };
      evt.sdkProcessingMetadata = {
        dynamicSamplingContext: getDynamicSamplingContextFromScope(this, currentScope),
        ...evt.sdkProcessingMetadata
      };
      return evt;
    });
  }
  /**
  * Processes the event and logs an error in case of rejection
  * @param event
  * @param hint
  * @param scope
  */
  _captureEvent(event, hint = {}, currentScope = getCurrentScope(), isolationScope = getIsolationScope()) {
    if (DEBUG_BUILD && isErrorEvent2(event)) debug.log(`Captured error event \`${getPossibleEventMessages(event)[0] || "<unknown>"}\``);
    return this._processEvent(event, hint, currentScope, isolationScope).then((finalEvent) => {
      return finalEvent.event_id;
    }, (reason) => {
      if (DEBUG_BUILD) {
        if (_isDoNotSendEventError(reason)) debug.log(reason.message);
        else if (_isInternalError(reason)) debug.warn(reason.message);
        else debug.warn(reason);
      }
    });
  }
  /**
  * Processes an event (either error or message) and sends it to Sentry.
  *
  * This also adds breadcrumbs and context information to the event. However,
  * platform specific meta data (such as the User's IP address) must be added
  * by the SDK implementor.
  *
  *
  * @param event The event to send to Sentry.
  * @param hint May contain additional information about the original exception.
  * @param currentScope A scope containing event metadata.
  * @returns A SyncPromise that resolves with the event or rejects in case event was/will not be send.
  */
  _processEvent(event, hint, currentScope, isolationScope) {
    const { sampleRate } = this.getOptions();
    return (rollSampleRate(event, sampleRate) ? this._countSampledOutError(event, hint, currentScope, isolationScope).then(() => {
      throw _makeSampledOutError(sampleRate);
    }) : this._applyFilters(event, hint, currentScope, isolationScope).then((processedEvent) => {
      if (isErrorEvent2(event)) this._updateSessions(processedEvent, currentScope, isolationScope);
      this.sendEvent(processedEvent, hint);
      return processedEvent;
    })).then(null, (reason) => {
      if (_isDoNotSendEventError(reason) || _isInternalError(reason)) throw reason;
      this.captureException(reason, {
        mechanism: {
          handled: false,
          type: "internal"
        },
        data: { __sentry__: true },
        originalException: reason
      });
      throw _makeInternalError(`Event processing pipeline threw an error, original event will not be sent. Details have been sent as a new event.
Reason: ${reason}`);
    });
  }
  /**
  * Runs the event processors and the matching `beforeSend*` callback, and records an outcome when one of them drops
  * the event.
  *
  * @returns A SyncPromise that resolves with the processed event, or rejects when the event is dropped.
  */
  _applyFilters(event, hint, currentScope, isolationScope) {
    const options = this.getOptions();
    const isTransaction = isTransactionEvent(event);
    const beforeSendLabel = `before send for type \`${event.type || "error"}\``;
    const dataCategory = getDataCategoryByType(event.type);
    let beforeSendDropReason = "before_send";
    let ignoredSpanCount = 0;
    let preparedSpanCount = 0;
    return this._prepareEvent(event, hint, currentScope, isolationScope).then((prepared) => {
      if (prepared === null) throw _makeDoNotSendEventError("An event processor returned `null`, will not send event.");
      preparedSpanCount = prepared.spans?.length || 0;
      if (isInternalException(hint)) return prepared;
      return processBeforeSend(options, prepared, hint, (reason) => {
        beforeSendDropReason = reason;
      }, (count) => {
        ignoredSpanCount = count;
      });
    }).then((processedEvent) => {
      if (ignoredSpanCount) this.recordDroppedEvent("ignored", "span", ignoredSpanCount);
      if (!isPlainObject(processedEvent) || processedEvent === null) {
        this.recordDroppedEvent(beforeSendDropReason, dataCategory);
        if (isTransaction) this.recordDroppedEvent(beforeSendDropReason, "span", 1 + preparedSpanCount - ignoredSpanCount);
        if (processedEvent !== null) throw _makeInternalError(`${beforeSendLabel} must return \`null\` or a valid event.`);
        throw _makeDoNotSendEventError(`${beforeSendDropReason === "ignored" ? "Transaction matched `ignoreSpans`" : `${beforeSendLabel} ${beforeSendDropReason === "callback_error" ? "threw an error" : "returned `null`"}`}, will not send event.`);
      }
      if (isTransaction) {
        const droppedSpanCount = preparedSpanCount - ignoredSpanCount - (processedEvent.spans?.length || 0);
        if (droppedSpanCount > 0) this.recordDroppedEvent("before_send", "span", droppedSpanCount);
      }
      const transactionInfo = processedEvent.transaction_info;
      if (isTransaction && transactionInfo && processedEvent.transaction !== event.transaction) {
        const source = "custom";
        processedEvent.transaction_info = {
          ...transactionInfo,
          source
        };
      }
      return processedEvent;
    });
  }
  /**
  * Occupies the client with processing and event
  */
  _process(taskProducer, dataCategory) {
    this._numProcessing++;
    this._promiseBuffer.add(taskProducer).then((value) => {
      this._numProcessing--;
      return value;
    }, (reason) => {
      this._numProcessing--;
      if (reason === SENTRY_BUFFER_FULL_ERROR) this.recordDroppedEvent("queue_overflow", dataCategory);
      return reason;
    });
  }
  /**
  * Clears outcomes on this client and returns them.
  */
  _clearOutcomes() {
    const outcomes = this._outcomes;
    this._outcomes = {};
    return Object.entries(outcomes).map(([key, quantity]) => {
      const [reason, category] = key.split(":");
      return {
        reason,
        category,
        quantity
      };
    });
  }
  /**
  * Sends client reports as an envelope.
  */
  _flushOutcomes() {
    DEBUG_BUILD && debug.log("Flushing outcomes...");
    const outcomes = this._clearOutcomes();
    if (outcomes.length === 0) {
      DEBUG_BUILD && debug.log("No outcomes to send");
      return;
    }
    if (!this._dsn) {
      DEBUG_BUILD && debug.log("No dsn provided, will not send outcomes");
      return;
    }
    DEBUG_BUILD && debug.log("Sending outcomes:", outcomes);
    const envelope = createClientReportEnvelope(outcomes, this._options.tunnel && dsnToString(this._dsn));
    this.sendEnvelope(envelope);
  }
};
function processBeforeSend(options, event, hint, onDrop, onIgnoredSpans) {
  const { beforeSend, ignoreSpans, beforeSendTransaction } = options;
  const beforeSendSpan = isStaticBeforeSendSpanCallback(options.beforeSendSpan) && options.beforeSendSpan;
  let processedEvent = event;
  if (isErrorEvent2(processedEvent) && beforeSend) {
    const errorEvent = processedEvent;
    return safeCallback(DEBUG_BUILD ? "The `beforeSend` callback threw an error, dropping the event:" : "", () => beforeSend(errorEvent, hint), () => {
      onDrop("callback_error");
      return null;
    });
  }
  if (isTransactionEvent(processedEvent)) {
    if (beforeSendSpan || ignoreSpans) {
      const rootSpanJson = convertTransactionEventToSpanJson(processedEvent);
      if (ignoreSpans?.length && shouldIgnoreSpan({
        description: rootSpanJson.description,
        op: rootSpanJson.op,
        attributes: rootSpanJson.data
      }, ignoreSpans)) {
        onDrop("ignored");
        return null;
      }
      if (beforeSendSpan) {
        const processedRootSpanJson = applyBeforeSendSpanCallback(rootSpanJson, beforeSendSpan);
        processedEvent = merge(event, convertSpanJsonToTransactionEvent(processedRootSpanJson));
      }
      if (processedEvent.spans) {
        const processedSpans = [];
        const initialSpans = processedEvent.spans;
        for (const span of initialSpans) {
          if (ignoreSpans?.length && shouldIgnoreSpan({
            description: span.description,
            op: span.op,
            attributes: span.data
          }, ignoreSpans)) {
            reparentChildSpans(initialSpans, span);
            continue;
          }
          if (beforeSendSpan) processedSpans.push(applyBeforeSendSpanCallback(span, beforeSendSpan));
          else processedSpans.push(span);
        }
        onIgnoredSpans(initialSpans.length - processedSpans.length);
        processedEvent.spans = processedSpans;
      }
    }
    if (beforeSendTransaction) return safeCallback(DEBUG_BUILD ? "The `beforeSendTransaction` callback threw an error, dropping the event:" : "", () => beforeSendTransaction(processedEvent, hint), () => {
      onDrop("callback_error");
      return null;
    });
  }
  return processedEvent;
}
__name(processBeforeSend, "processBeforeSend");
function rollSampleRate(event, sampleRate) {
  const parsedSampleRate = typeof sampleRate === "undefined" ? void 0 : parseSampleRate(sampleRate);
  return isErrorEvent2(event) && typeof parsedSampleRate === "number" && safeMathRandom() > parsedSampleRate;
}
__name(rollSampleRate, "rollSampleRate");
function isErrorEvent2(event) {
  return event.type === void 0;
}
__name(isErrorEvent2, "isErrorEvent");
function isTransactionEvent(event) {
  return event.type === "transaction";
}
__name(isTransactionEvent, "isTransactionEvent");
function parseCookieHeader(value, headerName) {
  return (Array.isArray(value) ? value : [value]).flatMap((headerValue) => {
    if (typeof headerValue !== "string") return [];
    return headerName === "set-cookie" ? splitJoinedSetCookieHeader(headerValue).flatMap((cookie) => cookie.split(";", 1)) : headerValue.split(";");
  }).map((segment) => segment.trim()).filter((segment) => segment !== "" && segment !== "=").map((segment) => {
    const equalSignIndex = segment.indexOf("=");
    return equalSignIndex === -1 ? ["", segment] : [segment.slice(0, equalSignIndex).trim(), segment.slice(equalSignIndex + 1).trim()];
  });
}
__name(parseCookieHeader, "parseCookieHeader");
function splitJoinedSetCookieHeader(headerValue) {
  return headerValue.split(/,(?=[^;=,]*=)/);
}
__name(splitJoinedSetCookieHeader, "splitJoinedSetCookieHeader");
function cookiePairsToRecord(pairs) {
  const record = {};
  for (const [name, value] of pairs) if (record[name] === void 0) record[name] = name === "" ? FILTERED_VALUE : decodeCookieValue(value);
  return record;
}
__name(cookiePairsToRecord, "cookiePairsToRecord");
function decodeCookieValue(value) {
  const unquoted = value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  try {
    return unquoted.indexOf("%") !== -1 ? decodeURIComponent(unquoted) : unquoted;
  } catch {
    return unquoted;
  }
}
__name(decodeCookieValue, "decodeCookieValue");
function decodeQueryKey(encodedKey) {
  try {
    return decodeURIComponent(encodedKey.replace(/\+/g, " "));
  } catch {
    return;
  }
}
__name(decodeQueryKey, "decodeQueryKey");
function filterQueryPair(pair, behavior) {
  const separatorIndex = pair.indexOf("=");
  const encodedKey = separatorIndex === -1 ? pair : pair.slice(0, separatorIndex);
  const key = decodeQueryKey(encodedKey);
  return key === void 0 || shouldFilterDataKey(key, behavior) ? `${encodedKey}=${FILTERED_VALUE}` : pair;
}
__name(filterQueryPair, "filterQueryPair");
function filterQueryParams(queryString, behavior) {
  if (!queryString || behavior === false) return;
  return queryString.split("&").map((pair) => filterQueryPair(pair, behavior)).join("&");
}
__name(filterQueryParams, "filterQueryParams");
function filterUrlFragment(fragment, behavior) {
  if (!fragment || behavior === false) return;
  const queryStart = fragment.indexOf("?");
  return `${queryStart === -1 ? "" : fragment.slice(0, queryStart + 1)}${(queryStart === -1 ? fragment : fragment.slice(queryStart + 1)).split("&").map((segment) => segment.includes("=") ? filterQueryPair(segment, behavior) : segment).join("&")}`;
}
__name(filterUrlFragment, "filterUrlFragment");
function filterUrlQuery(url, behavior) {
  const fragmentStart = url.indexOf("#");
  const beforeFragment = fragmentStart === -1 ? url : url.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? void 0 : url.slice(fragmentStart + 1);
  const queryStart = beforeFragment.indexOf("?");
  let filteredUrl = beforeFragment;
  if (queryStart !== -1) {
    const filteredQuery = filterQueryParams(beforeFragment.slice(queryStart + 1), behavior);
    filteredUrl = `${beforeFragment.slice(0, queryStart)}${filteredQuery ? `?${filteredQuery}` : ""}`;
  }
  const filteredFragment = fragment === void 0 ? void 0 : filterUrlFragment(fragment, behavior);
  return filteredFragment ? `${filteredUrl}#${filteredFragment}` : filteredUrl;
}
__name(filterUrlQuery, "filterUrlQuery");
function urlQueryParamsBehavior(client) {
  return (client ?? getClient())?.getDataCollectionOptions().urlQueryParams ?? true;
}
__name(urlQueryParamsBehavior, "urlQueryParamsBehavior");
function filterCollectedUrl(url, client) {
  return url === void 0 ? void 0 : filterUrlQuery(url, urlQueryParamsBehavior(client));
}
__name(filterCollectedUrl, "filterCollectedUrl");
function filterCollectedUrlQuery(query, client) {
  return query ? filterQueryParams(query, urlQueryParamsBehavior(client)) : void 0;
}
__name(filterCollectedUrlQuery, "filterCollectedUrlQuery");
function filterCollectedUrlFragment(fragment, client) {
  return fragment ? filterUrlFragment(fragment, urlQueryParamsBehavior(client)) : void 0;
}
__name(filterCollectedUrlFragment, "filterCollectedUrlFragment");
function createCheckInEnvelope(checkIn, dynamicSamplingContext, metadata, tunnel, dsn) {
  const headers = { sent_at: new Date(safeDateNow()).toISOString() };
  if (metadata?.sdk) headers.sdk = {
    name: metadata.sdk.name,
    version: metadata.sdk.version
  };
  if (!!tunnel && !!dsn) headers.dsn = dsnToString(dsn);
  if (dynamicSamplingContext) headers.trace = dynamicSamplingContext;
  const item = createCheckInEnvelopeItem(checkIn);
  return createEnvelope(headers, [item]);
}
__name(createCheckInEnvelope, "createCheckInEnvelope");
function createCheckInEnvelopeItem(checkIn) {
  return [{ type: "check_in" }, checkIn];
}
__name(createCheckInEnvelopeItem, "createCheckInEnvelopeItem");
var DEFAULT_BASE_URL = "thismessage:/";
function isURLObjectRelative(url) {
  return "isRelative" in url;
}
__name(isURLObjectRelative, "isURLObjectRelative");
function parseStringToURLObject(url, urlBase) {
  const isRelative = !/^[^/?#]+:\/\//.test(url) && !url.startsWith("//");
  const base = urlBase ?? (isRelative ? DEFAULT_BASE_URL : void 0);
  try {
    if ("canParse" in URL && !URL.canParse(url, base)) return;
    const fullUrlObject = new URL(url, base);
    if (isRelative) return {
      isRelative,
      pathname: fullUrlObject.pathname,
      search: fullUrlObject.search,
      hash: fullUrlObject.hash
    };
    if (typeof fullUrlObject.host !== "string") return;
    return fullUrlObject;
  } catch {
  }
}
__name(parseStringToURLObject, "parseStringToURLObject");
function getSanitizedUrlStringFromUrlObject(url) {
  if (isURLObjectRelative(url)) return url.pathname;
  const newUrl = new URL(url);
  newUrl.search = "";
  newUrl.hash = "";
  if (["80", "443"].includes(newUrl.port)) newUrl.port = "";
  return stringifyUrlWithFilteredCredentials(newUrl);
}
__name(getSanitizedUrlStringFromUrlObject, "getSanitizedUrlStringFromUrlObject");
function stringifyUrlWithFilteredCredentials(url) {
  if (!url.username && !url.password) return url.toString();
  const urlWithoutCredentials = new URL(url);
  urlWithoutCredentials.username = "";
  urlWithoutCredentials.password = "";
  return urlWithoutCredentials.toString().replace("://", "://[filtered]:[filtered]@");
}
__name(stringifyUrlWithFilteredCredentials, "stringifyUrlWithFilteredCredentials");
function getUrlQuery(query) {
  return query?.replace(/^\?/, "") || void 0;
}
__name(getUrlQuery, "getUrlQuery");
function getUrlFragment(fragment) {
  return fragment?.replace(/^#/, "") || void 0;
}
__name(getUrlFragment, "getUrlFragment");
function getUrlDomain(url, base) {
  try {
    return new URL(url, base).hostname || void 0;
  } catch {
    return;
  }
}
__name(getUrlDomain, "getUrlDomain");
function getHttpSpanNameFromUrlObject(urlObject, kind, request, routeName) {
  return `${request?.method?.toUpperCase() ?? "GET"} ${routeName ? routeName : urlObject ? kind === "client" ? getSanitizedUrlStringFromUrlObject(urlObject) : urlObject.pathname : "/"}`;
}
__name(getHttpSpanNameFromUrlObject, "getHttpSpanNameFromUrlObject");
function getHttpSpanDetailsFromUrlObject(urlObject, kind, spanOrigin, request, routeName, client) {
  const attributes = { [Wb]: spanOrigin };
  let nameSource = "url";
  if (routeName) {
    attributes[kind === "server" ? Bl : a_] = routeName;
    nameSource = "route";
  }
  if (request?.method) attributes[gl] = request.method.toUpperCase();
  if (urlObject) {
    attributes[Fy] = filterCollectedUrl(isURLObjectRelative(urlObject) ? getSanitizedUrlStringFromUrlObject(urlObject) : urlObject.href, client);
    attributes[e_] = filterCollectedUrlQuery(getUrlQuery(urlObject.search), client);
    attributes[jy] = filterCollectedUrlFragment(getUrlFragment(urlObject.hash), client);
    if (urlObject.pathname) {
      attributes[Hy] = urlObject.pathname;
      if (urlObject.pathname === "/") nameSource = "route";
    }
    if (!isURLObjectRelative(urlObject)) {
      if (urlObject.port) attributes[$y] = Number(urlObject.port);
      if (urlObject.protocol) attributes[i_] = urlObject.protocol.replace(/:$/, "");
      if (urlObject.hostname) attributes[kind === "server" ? zg : Wy] = urlObject.hostname;
    }
  }
  if (kind === "server") attributes[mg] = nameSource;
  return [getHttpSpanNameFromUrlObject(urlObject, kind, request, routeName), attributes];
}
__name(getHttpSpanDetailsFromUrlObject, "getHttpSpanDetailsFromUrlObject");
function stripUrlQueryAndFragment(urlPath) {
  return urlPath.split(/[?#]/, 1)[0];
}
__name(stripUrlQueryAndFragment, "stripUrlQueryAndFragment");
function stripDataUrlContent(url, includeDataPrefix = true) {
  if (url.startsWith("data:")) {
    const match = url.match(/^data:([^;,]+)/);
    const mimeType = match ? match[1] : "text/plain";
    const isBase64 = url.includes(";base64,");
    const dataStart = url.indexOf(",");
    let dataPrefix = "";
    if (includeDataPrefix && dataStart !== -1) {
      const data = url.slice(dataStart + 1);
      dataPrefix = data.length > 10 ? `${data.slice(0, 10)}... [truncated]` : data;
    }
    return `data:${mimeType}${isBase64 ? ",base64" : ""}${dataPrefix ? `,${dataPrefix}` : ""}`;
  }
  return url;
}
__name(stripDataUrlContent, "stripDataUrlContent");
function isSentryRequestUrl(url, client) {
  const dsn = client?.getDsn();
  const tunnel = client?.getOptions().tunnel;
  return checkDsn(url, dsn) || checkTunnel(url, tunnel);
}
__name(isSentryRequestUrl, "isSentryRequestUrl");
function checkTunnel(url, tunnel) {
  if (!tunnel) return false;
  return removeTrailingSlash(url) === removeTrailingSlash(tunnel);
}
__name(checkTunnel, "checkTunnel");
function checkDsn(url, dsn) {
  const urlParts = parseStringToURLObject(url);
  if (!urlParts || isURLObjectRelative(urlParts)) return false;
  if (!dsn) return false;
  return hostnameMatchesDsnHost(urlParts.hostname, dsn.host) && /(^|&|\?)sentry_key=/.test(urlParts.search);
}
__name(checkDsn, "checkDsn");
function hostnameMatchesDsnHost(hostname, dsnHost) {
  return hostname === dsnHost || dsnHost.length > 0 && hostname.endsWith(`.${dsnHost}`);
}
__name(hostnameMatchesDsnHost, "hostnameMatchesDsnHost");
function removeTrailingSlash(str) {
  return str[str.length - 1] === "/" ? str.slice(0, -1) : str;
}
__name(removeTrailingSlash, "removeTrailingSlash");
function fnv1a32(input) {
  let hash = 2166136261;
  const bytes = encodeUTF8(input);
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
__name(fnv1a32, "fnv1a32");
function getTunnelStore() {
  return getGlobalSingleton("tunnelStore", () => ({ clients: /* @__PURE__ */ new WeakMap() }));
}
__name(getTunnelStore, "getTunnelStore");
function getClientTunnel(client) {
  return getTunnelStore().clients.get(client);
}
__name(getClientTunnel, "getClientTunnel");
function setClientTunnel(client, state) {
  const { clients } = getTunnelStore();
  clients.set(client, {
    ...clients.get(client),
    ...state
  });
}
__name(setClientTunnel, "setClientTunnel");
function getStoredTunnelDefaults() {
  return getTunnelStore().defaults;
}
__name(getStoredTunnelDefaults, "getStoredTunnelDefaults");
function setServedTunnel(client, tunnelOptions, forward) {
  const allowedDsns = resolveAllowedDsns(tunnelOptions.allowedDsns, client.getDsn());
  const servedTunnel = {
    paths: resolveTunnelPaths(tunnelOptions, allowedDsns),
    basePath: tunnelOptions.basePath,
    allowedDsns,
    forward,
    intercept: tunnelOptions.intercept !== false
  };
  setClientTunnel(client, { served: servedTunnel });
  return servedTunnel;
}
__name(setServedTunnel, "setServedTunnel");
function getServedTunnel(client = getClient()) {
  return client && getClientTunnel(client)?.served;
}
__name(getServedTunnel, "getServedTunnel");
function getTunnelPath(dsn) {
  const components = dsn ? makeDsn(dsn) : getClient()?.getDsn();
  return components ? `/${fnv1a32(dsnToString(components))}` : void 0;
}
__name(getTunnelPath, "getTunnelPath");
function resolveTunnelPaths(tunnelOptions, allowedDsns) {
  const fixedPath = normalizeTunnelBasePath(tunnelOptions.path);
  if (fixedPath) return [fixedPath];
  const paths = allowedDsns.map((dsn) => getTunnelPath(dsn));
  return [...new Set(paths.filter((path) => !!path))];
}
__name(resolveTunnelPaths, "resolveTunnelPaths");
function getTunnelIgnoreSpanFilters(tunnelOptions, paths) {
  if (!paths.length) return [];
  const pathPattern = `${escapeStringForRegex(normalizeTunnelBasePath(tunnelOptions.basePath))}(?:${paths.map(escapeStringForRegex).join("|")})/?`;
  return [{ attributes: { [Hy]: new RegExp(`^${pathPattern}$`) } }, { attributes: { "http.url": new RegExp(`^[a-z][a-z\\d+.-]*://[^/]+${pathPattern}(?:[?#].*)?$`) } }];
}
__name(getTunnelIgnoreSpanFilters, "getTunnelIgnoreSpanFilters");
function normalizeTunnelBasePath(basePath) {
  const path = (basePath?.startsWith("./") ? basePath.slice(1) : basePath ?? "").replace(/\/$/, "");
  return !path || path.startsWith("/") ? path : `/${path}`;
}
__name(normalizeTunnelBasePath, "normalizeTunnelBasePath");
function matchesTunnel(request, tunnel) {
  if (request.method !== "POST" || !request.url) return false;
  const path = stripBasePath(parseStringToURLObject(request.url)?.pathname || "/", tunnel.basePath);
  return path !== void 0 && tunnel.paths.includes(path.replace(/\/$/, ""));
}
__name(matchesTunnel, "matchesTunnel");
function isServedTunnelRequest(request, client) {
  try {
    return !!matchServedTunnel(request, client);
  } catch (error2) {
    DEBUG_BUILD && debug.error("Sentry tunnel: failed to match a request", error2);
    return false;
  }
}
__name(isServedTunnelRequest, "isServedTunnelRequest");
function getServedTunnelMatch(request, client) {
  const servedTunnel = matchServedTunnel(request, client);
  return servedTunnel?.intercept ? servedTunnel : void 0;
}
__name(getServedTunnelMatch, "getServedTunnelMatch");
function matchServedTunnel(request, client) {
  const servedTunnel = getServedTunnel(client);
  return servedTunnel?.allowedDsns.length && matchesTunnel(request, servedTunnel) ? servedTunnel : void 0;
}
__name(matchServedTunnel, "matchServedTunnel");
function handleServedTunnelRequest(request, client) {
  let servedTunnel;
  try {
    servedTunnel = request.body && getServedTunnelMatch(request, client);
    if (!servedTunnel) return;
  } catch (error2) {
    DEBUG_BUILD && debug.error("Sentry tunnel: failed to match a request", error2);
    return;
  }
  const { forward, allowedDsns } = servedTunnel;
  return Promise.resolve().then(() => forward(request, allowedDsns)).catch((error2) => {
    DEBUG_BUILD && debug.error("Sentry tunnel: failed to forward a request", error2);
    return new Response(null, { status: 500 });
  });
}
__name(handleServedTunnelRequest, "handleServedTunnelRequest");
function resolveAllowedDsns(allowedDsns, ownDsn) {
  const dsns = /* @__PURE__ */ new Set();
  for (const components of [...(allowedDsns ?? []).map((dsn) => makeDsn(dsn)), ownDsn]) if (components) dsns.add(dsnToString(components));
  return [...dsns];
}
__name(resolveAllowedDsns, "resolveAllowedDsns");
function stripBasePath(pathname, basePath) {
  const base = normalizeTunnelBasePath(basePath);
  if (!base) return pathname;
  return pathname === base || pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : void 0;
}
__name(stripBasePath, "stripBasePath");
var NOT_PROPAGATED_MESSAGE = "[Tracing] Not injecting trace data for url because it does not match tracePropagationTargets:";
var NORMALIZED_REGEXP_CACHE = /* @__PURE__ */ new WeakMap();
function normalizeRegExpTarget(pattern) {
  const flags = `${pattern.flags.replace(/[gy]/g, "")}${pattern.ignoreCase ? "" : "i"}`;
  if (flags === pattern.flags) return pattern;
  const cached = NORMALIZED_REGEXP_CACHE.get(pattern);
  if (cached) return cached;
  const normalizedPattern = new RegExp(pattern.source, flags);
  NORMALIZED_REGEXP_CACHE.set(pattern, normalizedPattern);
  return normalizedPattern;
}
__name(normalizeRegExpTarget, "normalizeRegExpTarget");
function matchesTracePropagationTargets(value, tracePropagationTargets, requireExactStringMatch = false) {
  const lowerCaseValue = value.toLowerCase();
  for (const target of tracePropagationTargets) if (isString(target)) {
    const lowerCaseTarget = target.toLowerCase();
    if (requireExactStringMatch ? lowerCaseValue === lowerCaseTarget : lowerCaseValue.includes(lowerCaseTarget)) return true;
  } else if (isRegExp(target) && normalizeRegExpTarget(target).test(value)) return true;
  return false;
}
__name(matchesTracePropagationTargets, "matchesTracePropagationTargets");
function shouldPropagateTraceForUrl(url, tracePropagationTargets, decisionMap) {
  if (typeof url !== "string" || !tracePropagationTargets) return true;
  const cachedDecision = decisionMap?.get(url);
  if (cachedDecision !== void 0) {
    DEBUG_BUILD && !cachedDecision && debug.log(NOT_PROPAGATED_MESSAGE, url);
    return cachedDecision;
  }
  const decision = matchesTracePropagationTargets(url, tracePropagationTargets);
  decisionMap?.set(url, decision);
  DEBUG_BUILD && !decision && debug.log(NOT_PROPAGATED_MESSAGE, url);
  return decision;
}
__name(shouldPropagateTraceForUrl, "shouldPropagateTraceForUrl");
var MAX_BODY_BYTE_LENGTH = 1048576;
var TEXT_CONTENT_TYPES = [
  "text/",
  "application/json",
  "application/x-www-form-urlencoded",
  "application/xml",
  "application/graphql"
];
function getMaxBodyByteLength(maxRequestBodySize) {
  if (maxRequestBodySize === "small") return 1e3;
  if (maxRequestBodySize === "medium") return 1e4;
  return MAX_BODY_BYTE_LENGTH;
}
__name(getMaxBodyByteLength, "getMaxBodyByteLength");
function winterCGHeadersToDict(winterCGHeaders) {
  const headers = {};
  try {
    winterCGHeaders.forEach((value, key) => {
      if (typeof value === "string") headers[key] = value;
    });
  } catch {
  }
  return headers;
}
__name(winterCGHeadersToDict, "winterCGHeadersToDict");
function winterCGRequestToRequestData(req) {
  const headers = winterCGHeadersToDict(req.headers);
  return {
    method: req.method,
    url: req.url,
    query_string: extractQueryParamsFromUrl(req.url),
    headers
  };
}
__name(winterCGRequestToRequestData, "winterCGRequestToRequestData");
function isTextualContentType(contentType) {
  if (!contentType) return false;
  const lowerContentType = contentType.toLowerCase();
  return TEXT_CONTENT_TYPES.some((type) => lowerContentType.includes(type));
}
__name(isTextualContentType, "isTextualContentType");
async function captureBodyFromWinterCGRequest(request, isolationScope, maxRequestBodySize) {
  try {
    const contentType = request.headers.get("content-type");
    if (!isTextualContentType(contentType)) {
      DEBUG_BUILD && debug.log("Skipping body capture for non-textual content type:", contentType);
      return;
    }
    if (!request.body) return;
    const contentLength = request.headers.get("content-length");
    const maxBodySize = getMaxBodyByteLength(maxRequestBodySize);
    if (contentLength) {
      const length = parseInt(contentLength, 10);
      if (!isNaN(length) && length > 1048576) {
        DEBUG_BUILD && debug.log("Skipping body capture: body too large", length);
        return;
      }
    }
    const bodyPromise = request.clone().text();
    const timeoutPromise = new Promise((resolve) => {
      safeUnref(setTimeout(() => resolve(null), 2e3));
    });
    const body = await Promise.race([bodyPromise, timeoutPromise]);
    if (body === null) {
      DEBUG_BUILD && debug.log("Timeout reading request body");
      return;
    }
    if (!body) return;
    const bytes = new TextEncoder().encode(body);
    const bodyByteLength = bytes.length;
    let truncatedBody;
    if (bodyByteLength > maxBodySize) truncatedBody = `${new TextDecoder().decode(bytes.slice(0, maxBodySize - 3))}...`;
    else truncatedBody = body;
    isolationScope.setSDKProcessingMetadata({ normalizedRequest: { data: truncatedBody } });
    DEBUG_BUILD && debug.log("Captured request body:", bodyByteLength, "bytes");
  } catch (error2) {
    DEBUG_BUILD && debug.error("Error capturing request body:", error2);
  }
}
__name(captureBodyFromWinterCGRequest, "captureBodyFromWinterCGRequest");
function httpHeadersToSpanAttributes(headers, dataCollection, lifecycle = "request") {
  const headerBehavior = lifecycle === "request" ? dataCollection.httpHeaders.request : dataCollection.httpHeaders.response;
  const cookieBehavior = dataCollection.cookies;
  const prefix = `http.${lifecycle}.header.`;
  const spanAttributes = {};
  try {
    const regularHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value == null) continue;
      const lowerKey = key.toLowerCase();
      if (lowerKey === "cookie" || lowerKey === "set-cookie") {
        if (cookieBehavior === false) continue;
        const cookies = parseCookieHeader(value, lowerKey);
        spanAttributes[`${prefix}${lowerKey}`] = cookies.length ? filterCookiePairs(cookies, cookieBehavior) : [FILTERED_VALUE];
      } else {
        if (headerBehavior === false) continue;
        if (Array.isArray(value)) regularHeaders[lowerKey] = value.filter((v) => v != null).map((v) => String(v));
        else if (typeof value === "string") regularHeaders[lowerKey] = [value];
      }
    }
    if (headerBehavior !== false) for (const [headerKey, headerValues] of Object.entries(regularHeaders)) spanAttributes[`${prefix}${headerKey}`] = shouldFilterDataKey(headerKey, headerBehavior, SENSITIVE_HEADER_NAME_SNIPPETS) ? [FILTERED_VALUE] : headerValues;
  } catch {
  }
  return spanAttributes;
}
__name(httpHeadersToSpanAttributes, "httpHeadersToSpanAttributes");
function filterCookiePairs(cookies, cookieBehavior) {
  return cookies.map(([cookieKey, cookieValue]) => {
    if (cookieKey === "") return FILTERED_VALUE;
    return shouldFilterDataKey(cookieKey, cookieBehavior, SENSITIVE_COOKIE_NAME_SNIPPETS) ? `${cookieKey}=${FILTERED_VALUE}` : `${cookieKey}=${cookieValue}`;
  });
}
__name(filterCookiePairs, "filterCookiePairs");
function extractQueryParamsFromUrl(url) {
  if (!url) return;
  try {
    return getUrlQuery(new URL(url, "http://s.io").search);
  } catch {
    return;
  }
}
__name(extractQueryParamsFromUrl, "extractQueryParamsFromUrl");
var DEFAULT_BREADCRUMBS = 100;
function addBreadcrumb(breadcrumb, hint) {
  const client = getClient();
  const isolationScope = getIsolationScope();
  if (!client) return;
  const { beforeBreadcrumb = null, maxBreadcrumbs = DEFAULT_BREADCRUMBS } = client.getOptions();
  if (maxBreadcrumbs <= 0) return;
  const mergedBreadcrumb = {
    timestamp: dateTimestampInSeconds(),
    ...breadcrumb
  };
  const finalBreadcrumb = beforeBreadcrumb ? safeCallback(DEBUG_BUILD ? "The `beforeBreadcrumb` callback threw an error, dropping the breadcrumb:" : "", () => consoleSandbox(() => beforeBreadcrumb(mergedBreadcrumb, hint)), () => null) : mergedBreadcrumb;
  if (finalBreadcrumb === null) return;
  if (client.emit) client.emit("beforeAddBreadcrumb", finalBreadcrumb, hint);
  isolationScope.addBreadcrumb(finalBreadcrumb, maxBreadcrumbs);
}
__name(addBreadcrumb, "addBreadcrumb");
function parseStackFrames(stackParser, error2) {
  return stackParser(error2.stack || getFetchErrorStack(error2) || "", 1);
}
__name(parseStackFrames, "parseStackFrames");
var FETCH_ERROR_STACK_KEY = "__sentry_fetch_stack__";
function setFetchErrorStack(error2, stack) {
  addNonEnumerableProperty(error2, FETCH_ERROR_STACK_KEY, stack);
}
__name(setFetchErrorStack, "setFetchErrorStack");
function getFetchErrorStack(error2) {
  const stack = error2[FETCH_ERROR_STACK_KEY];
  return typeof stack === "string" ? stack : void 0;
}
__name(getFetchErrorStack, "getFetchErrorStack");
var FETCH_ERROR_URL_HOST_KEY = "__sentry_fetch_url_host__";
function setFetchErrorUrlHost(error2, host) {
  addNonEnumerableProperty(error2, FETCH_ERROR_URL_HOST_KEY, host);
}
__name(setFetchErrorUrlHost, "setFetchErrorUrlHost");
function getFetchErrorUrlHost(error2) {
  const host = isError(error2) ? error2[FETCH_ERROR_URL_HOST_KEY] : void 0;
  return typeof host === "string" ? host : void 0;
}
__name(getFetchErrorUrlHost, "getFetchErrorUrlHost");
function _enhanceErrorWithSentryInfo(error2) {
  const message2 = errorMessageToString(error2.message);
  const host = getFetchErrorUrlHost(error2);
  if (host) return `${message2} (${host})`;
  return message2;
}
__name(_enhanceErrorWithSentryInfo, "_enhanceErrorWithSentryInfo");
function errorMessageToString(message2) {
  if (typeof message2 === "string") return message2;
  if (message2 == null) return "";
  if (isPrimitive(message2)) return String(message2);
  if (isPlainObject(message2) || Array.isArray(message2)) {
    const json3 = stringify(message2, "");
    if (json3) return json3;
  }
  return stringifyValue(void 0, message2);
}
__name(errorMessageToString, "errorMessageToString");
function exceptionFromError(stackParser, error2) {
  const exception = {
    type: error2.name || error2.constructor.name,
    value: _enhanceErrorWithSentryInfo(error2)
  };
  const frames = parseStackFrames(stackParser, error2);
  if (frames.length) exception.stacktrace = { frames };
  return exception;
}
__name(exceptionFromError, "exceptionFromError");
function getErrorPropertyFromObject(obj) {
  for (const prop in obj) if (Object.prototype.hasOwnProperty.call(obj, prop)) {
    const value = obj[prop];
    if (isError(value)) return value;
  }
}
__name(getErrorPropertyFromObject, "getErrorPropertyFromObject");
function getMessageForObject(exception) {
  if ("name" in exception && typeof exception.name === "string") {
    let message2 = `'${exception.name}' captured as exception`;
    if ("message" in exception && typeof exception.message === "string") message2 += ` with message '${exception.message}'`;
    return message2;
  } else if ("message" in exception && typeof exception.message === "string") return exception.message;
  const keys = extractExceptionKeysForMessage(exception);
  if (isErrorEvent(exception)) return `Event \`ErrorEvent\` captured as exception with message \`${exception.message}\``;
  const className = getObjectClassName(exception);
  return `${className && className !== "Object" ? `'${className}'` : "Object"} captured as exception with keys: ${keys}`;
}
__name(getMessageForObject, "getMessageForObject");
function getObjectClassName(obj) {
  try {
    const prototype = Object.getPrototypeOf(obj);
    return prototype ? prototype.constructor.name : void 0;
  } catch {
  }
}
__name(getObjectClassName, "getObjectClassName");
function getException(client, mechanism, exception, hint) {
  if (isError(exception)) return [exception, void 0];
  mechanism.synthetic = true;
  if (isPlainObject(exception)) {
    const normalizeDepth = client?.getOptions().normalizeDepth;
    const extras = { ["__serialized__"]: normalizeToSize(exception, normalizeDepth) };
    const errorFromProp = getErrorPropertyFromObject(exception);
    if (errorFromProp) return [errorFromProp, extras];
    const message2 = getMessageForObject(exception);
    const ex2 = hint?.syntheticException || new Error(message2);
    ex2.message = message2;
    return [ex2, extras];
  }
  const ex = hint?.syntheticException || new Error(exception);
  ex.message = `${exception}`;
  return [ex, void 0];
}
__name(getException, "getException");
function eventFromUnknownInput(client, stackParser, exception, hint) {
  const mechanism = hint?.data && hint.data.mechanism || {
    handled: true,
    type: "generic"
  };
  const [ex, extras] = getException(client, mechanism, exception, hint);
  const event = { exception: { values: [exceptionFromError(stackParser, ex)] } };
  if (extras) event.extra = extras;
  addExceptionTypeValue(event, void 0, void 0);
  addExceptionMechanism(event, mechanism);
  return {
    ...event,
    event_id: hint?.event_id
  };
}
__name(eventFromUnknownInput, "eventFromUnknownInput");
function eventFromMessage(stackParser, message2, level = "info", hint, attachStacktrace) {
  const event = {
    event_id: hint?.event_id,
    level
  };
  if (attachStacktrace && hint?.syntheticException) {
    const frames = parseStackFrames(stackParser, hint.syntheticException);
    if (frames.length) {
      event.exception = { values: [{
        value: message2,
        stacktrace: { frames }
      }] };
      addExceptionMechanism(event, { synthetic: true });
    }
  }
  if (isParameterizedString(message2)) {
    const { __sentry_template_string__, __sentry_template_values__ } = message2;
    event.logentry = {
      message: __sentry_template_string__,
      params: __sentry_template_values__
    };
    return event;
  }
  event.message = message2;
  return event;
}
__name(eventFromMessage, "eventFromMessage");
var ipHeaderNames = [
  "X-Client-IP",
  "X-Forwarded-For",
  "Fly-Client-IP",
  "CF-Connecting-IP",
  "Fastly-Client-Ip",
  "True-Client-Ip",
  "X-Real-IP",
  "X-Cluster-Client-IP",
  "X-Forwarded",
  "Forwarded-For",
  "Forwarded",
  "X-Vercel-Forwarded-For"
];
function getClientIPAddress$1(headers) {
  const lowerCaseHeaders = {};
  for (const key of Object.keys(headers)) lowerCaseHeaders[key.toLowerCase()] = headers[key];
  return ipHeaderNames.map((headerName) => {
    const rawValue = lowerCaseHeaders[headerName.toLowerCase()];
    const value = Array.isArray(rawValue) ? rawValue.join(";") : rawValue;
    if (headerName === "Forwarded") return parseForwardedHeader(value);
    return value?.split(",").map((v) => v.trim());
  }).reduce((acc, val) => {
    if (!val) return acc;
    return acc.concat(val);
  }, []).find((ip) => ip !== null && isIP(ip)) || null;
}
__name(getClientIPAddress$1, "getClientIPAddress$1");
function parseForwardedHeader(value) {
  if (!value) return null;
  for (const part of value.split(";")) if (part.startsWith("for=")) return part.slice(4);
  return null;
}
__name(parseForwardedHeader, "parseForwardedHeader");
function isIP(str) {
  return /(?:^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}$)|(?:^(?:(?:[a-fA-F\d]{1,4}:){7}(?:[a-fA-F\d]{1,4}|:)|(?:[a-fA-F\d]{1,4}:){6}(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|:[a-fA-F\d]{1,4}|:)|(?:[a-fA-F\d]{1,4}:){5}(?::(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,2}|:)|(?:[a-fA-F\d]{1,4}:){4}(?:(?::[a-fA-F\d]{1,4}){0,1}:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,3}|:)|(?:[a-fA-F\d]{1,4}:){3}(?:(?::[a-fA-F\d]{1,4}){0,2}:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,4}|:)|(?:[a-fA-F\d]{1,4}:){2}(?:(?::[a-fA-F\d]{1,4}){0,3}:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,5}|:)|(?:[a-fA-F\d]{1,4}:){1}(?:(?::[a-fA-F\d]{1,4}){0,4}:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,6}|:)|(?::(?:(?::[a-fA-F\d]{1,4}){0,5}:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}|(?::[a-fA-F\d]{1,4}){1,7}|:)))(?:%[0-9a-zA-Z]{1,})?$)/.test(str);
}
__name(isIP, "isIP");
var IP_HEADER_NAMES = /* @__PURE__ */ (() => new Set(ipHeaderNames.map((name) => name.toLowerCase())))();
function getClientIPAddress(headers) {
  const normalized = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (value == null || !IP_HEADER_NAMES.has(name)) continue;
    const joined = Array.isArray(value) ? value.join(",") : value;
    normalized[key] = name === "forwarded" ? normalizeForwardedHeader(joined) : joined.split(",").map((ip) => stripPort(ip.trim())).join(",");
  }
  return getClientIPAddress$1(normalized);
}
__name(getClientIPAddress, "getClientIPAddress");
function normalizeForwardedHeader(value) {
  const forPair = value.split(/[,;]/).map((part) => part.trim()).find((part) => part.slice(0, 4).toLowerCase() === "for=");
  return forPair ? `for=${stripPort(forPair.slice(4).replace(/^"(.*)"$/, "$1"))}` : "";
}
__name(normalizeForwardedHeader, "normalizeForwardedHeader");
function stripPort(ip) {
  return ip.match(/^\[([^\]]+)\](?::\d+)?$/)?.[1] ?? ip.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)?.[1] ?? ip;
}
__name(stripPort, "stripPort");
function _getTraceInfoFromScope(client, scope) {
  if (!scope) return [void 0, void 0];
  return withScope(scope, () => {
    const span = getActiveSpan();
    const traceContext = span ? spanToTraceContext(span) : getTraceContextFromScope(scope);
    return [span ? getDynamicSamplingContextFromSpan(span) : getDynamicSamplingContextFromScope(client, scope), traceContext];
  });
}
__name(_getTraceInfoFromScope, "_getTraceInfoFromScope");
function instrumentFetchRequest(handlerData, shouldCreateSpan2, shouldAttachHeaders, spans, instrumentFetchRequestOptions) {
  if (!handlerData.fetchData) return;
  const { method, url } = handlerData.fetchData;
  const shouldCreateSpanResult = hasSpansEnabled() && shouldCreateSpan2(url);
  if (handlerData.endTimestamp) {
    const spanId = handlerData.fetchData.__span;
    if (!spanId) return;
    const span2 = spans[spanId];
    if (span2) {
      if (shouldCreateSpanResult) {
        endSpan(span2, handlerData);
        _callOnRequestSpanEnd(span2, handlerData, instrumentFetchRequestOptions);
      }
      delete spans[spanId];
    }
    return;
  }
  const { spanOrigin = "auto.http.browser", propagateTraceparent = false, urlBase } = instrumentFetchRequestOptions ?? {};
  const client = getClient();
  const hasParent = !!getActiveSpan();
  const shouldEmitSpan = hasParent || !!client && hasSpanStreamingEnabled(client);
  const span = shouldCreateSpanResult && shouldEmitSpan ? startInactiveSpan$1(getSpanStartOptions(url, method, spanOrigin, client, urlBase)) : new SentryNonRecordingSpan();
  const spanForTraceHeaders = spanIsIgnored(span) && hasParent ? void 0 : span;
  if (shouldCreateSpanResult && !shouldEmitSpan) client?.recordDroppedEvent("no_parent_span", "span");
  handlerData.fetchData.__span = span.spanContext().spanId;
  spans[span.spanContext().spanId] = span;
  if (shouldAttachHeaders(handlerData.fetchData.url)) {
    const request = handlerData.args[0];
    const options = { ...handlerData.args[1] || {} };
    const headers = _INTERNAL_getTracingHeadersForFetchRequest(request, options, hasSpansEnabled() && shouldEmitSpan ? spanForTraceHeaders : void 0, propagateTraceparent);
    if (headers) {
      handlerData.args[1] = options;
      options.headers = headers;
    }
  }
  if (client) {
    const fetchHint = {
      input: handlerData.args,
      response: handlerData.response,
      startTimestamp: handlerData.startTimestamp,
      endTimestamp: handlerData.endTimestamp
    };
    client.emit("beforeOutgoingRequestSpan", span, fetchHint);
  }
  return span;
}
__name(instrumentFetchRequest, "instrumentFetchRequest");
function _callOnRequestSpanEnd(span, handlerData, instrumentFetchRequestOptions) {
  instrumentFetchRequestOptions?.onRequestSpanEnd?.(span, {
    headers: handlerData.response?.headers,
    error: handlerData.error
  });
}
__name(_callOnRequestSpanEnd, "_callOnRequestSpanEnd");
function _INTERNAL_getTracingHeadersForFetchRequest(request, fetchOptionsObj, span, propagateTraceparent) {
  const traceHeaders = getTraceData({
    span,
    propagateTraceparent
  });
  const sentryTrace = traceHeaders["sentry-trace"];
  const baggage = traceHeaders.baggage;
  const traceparent = traceHeaders.traceparent;
  if (!sentryTrace) return;
  const originalHeaders = fetchOptionsObj.headers || (isRequest(request) ? request.headers : void 0);
  if (!originalHeaders) return {
    "sentry-trace": sentryTrace,
    ...baggage && { baggage },
    ...traceparent && { traceparent }
  };
  else if (isHeaders(originalHeaders)) {
    const newHeaders = new Headers(originalHeaders);
    if (!newHeaders.get("sentry-trace")) newHeaders.set("sentry-trace", sentryTrace);
    if (propagateTraceparent && traceparent && !newHeaders.get("traceparent")) newHeaders.set("traceparent", traceparent);
    if (baggage) {
      const prevBaggageHeader = newHeaders.get("baggage");
      if (!prevBaggageHeader) newHeaders.set("baggage", baggage);
      else if (!baggageHeaderHasSentryBaggageValues(prevBaggageHeader)) newHeaders.set("baggage", `${prevBaggageHeader},${baggage}`);
    }
    return newHeaders;
  } else if (isHeadersInitTupleArray(originalHeaders)) {
    const newHeaders = [...originalHeaders];
    if (!newHeaders.find((header) => header[0] === "sentry-trace")) newHeaders.push(["sentry-trace", sentryTrace]);
    if (propagateTraceparent && traceparent && !newHeaders.find((header) => header[0] === "traceparent")) newHeaders.push(["traceparent", traceparent]);
    const prevBaggageHeaderWithSentryValues = originalHeaders.find((header) => header[0] === "baggage" && typeof header[1] === "string" && baggageHeaderHasSentryBaggageValues(header[1]));
    if (baggage && !prevBaggageHeaderWithSentryValues) newHeaders.push(["baggage", baggage]);
    return newHeaders;
  } else {
    const existingSentryTraceHeader = "sentry-trace" in originalHeaders ? originalHeaders["sentry-trace"] : void 0;
    const existingTraceparentHeader = "traceparent" in originalHeaders ? originalHeaders.traceparent : void 0;
    const existingBaggageHeader = "baggage" in originalHeaders ? originalHeaders.baggage : void 0;
    const newBaggageHeaders = existingBaggageHeader ? Array.isArray(existingBaggageHeader) ? [...existingBaggageHeader] : [existingBaggageHeader] : [];
    const prevBaggageHeaderWithSentryValues = existingBaggageHeader && (Array.isArray(existingBaggageHeader) ? existingBaggageHeader.find((headerItem) => baggageHeaderHasSentryBaggageValues(headerItem)) : baggageHeaderHasSentryBaggageValues(existingBaggageHeader));
    if (baggage && !prevBaggageHeaderWithSentryValues) newBaggageHeaders.push(baggage);
    const newHeaders = Object.assign({}, originalHeaders, {
      "sentry-trace": existingSentryTraceHeader ?? sentryTrace,
      ...newBaggageHeaders.length > 0 && { baggage: newBaggageHeaders.join(",") }
    });
    if (propagateTraceparent && traceparent && !existingTraceparentHeader) newHeaders.traceparent = traceparent;
    return newHeaders;
  }
}
__name(_INTERNAL_getTracingHeadersForFetchRequest, "_INTERNAL_getTracingHeadersForFetchRequest");
function endSpan(span, handlerData) {
  if (handlerData.response) {
    setHttpStatus(span, handlerData.response.status);
    const contentLength = handlerData.response?.headers?.get("content-length");
    if (contentLength) {
      const contentLengthNum = parseInt(contentLength);
      if (contentLengthNum > 0) span.setAttribute(wl, contentLengthNum);
    }
  } else if (handlerData.error) span.setStatus({
    code: 2,
    message: "internal_error"
  });
  span.end();
}
__name(endSpan, "endSpan");
function baggageHeaderHasSentryBaggageValues(baggageHeader) {
  if (typeof baggageHeader !== "string") return false;
  return baggageHeader.split(",").some((baggageEntry) => baggageEntry.trim().startsWith(SENTRY_BAGGAGE_KEY_PREFIX));
}
__name(baggageHeaderHasSentryBaggageValues, "baggageHeaderHasSentryBaggageValues");
function isHeaders(headers) {
  return typeof Headers !== "undefined" && isInstanceOf(headers, Headers);
}
__name(isHeaders, "isHeaders");
function isHeadersInitTupleArray(headers) {
  if (!Array.isArray(headers)) return false;
  return headers.every((item) => Array.isArray(item) && item.length === 2 && typeof item[0] === "string");
}
__name(isHeadersInitTupleArray, "isHeadersInitTupleArray");
function getSpanStartOptions(url, method, spanOrigin, client, urlBase) {
  const isStreamed = !!client && hasSpanStreamingEnabled(client);
  const domain = getUrlDomain(url, urlBase);
  if (url.startsWith("data:")) {
    const sanitizedUrl2 = stripDataUrlContent(url);
    return {
      name: isStreamed ? method : `${method} ${sanitizedUrl2}`,
      attributes: getFetchSpanAttributes(url, void 0, method, spanOrigin, client, domain)
    };
  }
  const parsedUrl = parseStringToURLObject(url);
  const sanitizedUrl = parsedUrl ? getSanitizedUrlStringFromUrlObject(parsedUrl) : url;
  return {
    name: isStreamed ? domain ? `${method} ${domain}` : method : `${method} ${sanitizedUrl}`,
    attributes: getFetchSpanAttributes(url, parsedUrl, method, spanOrigin, client, domain, urlBase)
  };
}
__name(getSpanStartOptions, "getSpanStartOptions");
function getFetchSpanAttributes(url, parsedUrl, method, spanOrigin, client, domain, urlBase) {
  const attributes = {
    [Fy]: filterCollectedUrl(stripDataUrlContent(url), client),
    type: "fetch",
    [gl]: method,
    [Wb]: spanOrigin,
    [Vb]: CE,
    [Ab]: "client",
    [Wy]: domain
  };
  if (parsedUrl) {
    if (!isURLObjectRelative(parsedUrl)) {
      attributes[Fy] = filterCollectedUrl(stripDataUrlContent(parsedUrl.href), client);
      attributes[zg] = parsedUrl.hostname;
      attributes[Wg] = parsedUrl.port ? Number(parsedUrl.port) : void 0;
      attributes[Hy] = parsedUrl.pathname;
      attributes[i_] = parsedUrl.protocol.replace(/:$/, "");
    } else if (urlBase) try {
      const resolvedUrl = new URL(url, urlBase);
      attributes[Hy] = resolvedUrl.pathname;
      attributes[i_] = resolvedUrl.protocol.replace(/:$/, "");
    } catch {
    }
    attributes[e_] = filterCollectedUrlQuery(getUrlQuery(parsedUrl.search), client);
    attributes[jy] = filterCollectedUrlFragment(getUrlFragment(parsedUrl.hash), client);
  }
  return attributes;
}
__name(getFetchSpanAttributes, "getFetchSpanAttributes");
var WINDOW = GLOBAL_OBJ;
function _isFetchSupported() {
  if (!("fetch" in WINDOW)) return false;
  try {
    new Headers();
    new Request("data:,");
    new Response();
    return true;
  } catch {
    return false;
  }
}
__name(_isFetchSupported, "_isFetchSupported");
function isNativeFunction(func) {
  return func && /^function\s+\w+\(\)\s+\{\s+\[native code\]\s+\}$/.test(func.toString());
}
__name(isNativeFunction, "isNativeFunction");
function supportsNativeFetch() {
  if (typeof EdgeRuntime === "string") return true;
  if (!_isFetchSupported()) return false;
  if (isNativeFunction(WINDOW.fetch)) return true;
  let result = false;
  const doc = WINDOW.document;
  if (doc && typeof doc.createElement === "function") try {
    const sandbox = doc.createElement("iframe");
    sandbox.hidden = true;
    doc.head.appendChild(sandbox);
    if (sandbox.contentWindow?.fetch) result = isNativeFunction(sandbox.contentWindow.fetch);
    doc.head.removeChild(sandbox);
  } catch (err) {
    DEBUG_BUILD && debug.warn("Could not create sandbox iframe for pure fetch check, bailing to window.fetch: ", err);
  }
  return result;
}
__name(supportsNativeFetch, "supportsNativeFetch");
function addFetchInstrumentationHandler(handler) {
  const type = "fetch";
  const removeHandler = addHandler(type, handler);
  maybeInstrument(type, () => instrumentFetch());
  return removeHandler;
}
__name(addFetchInstrumentationHandler, "addFetchInstrumentationHandler");
function instrumentFetch(onFetchResolved) {
  if (isBrowser() && !supportsNativeFetch()) return;
  fill(GLOBAL_OBJ, "fetch", function(originalFetch) {
    return new Proxy(originalFetch, { apply(target, _thisArg, args) {
      const virtualError = /* @__PURE__ */ new Error();
      const { method, url } = parseFetchArgs(args);
      const handlerData = {
        args,
        fetchData: {
          method,
          url
        },
        startTimestamp: timestampInSeconds() * 1e3,
        virtualError,
        headers: getHeadersFromFetchArgs(args)
      };
      if (!onFetchResolved) triggerHandlers("fetch", { ...handlerData });
      return Reflect.apply(target, GLOBAL_OBJ, args).then(async (response) => {
        if (onFetchResolved) onFetchResolved(response);
        else triggerHandlers("fetch", {
          ...handlerData,
          endTimestamp: timestampInSeconds() * 1e3,
          response
        });
        return response;
      }, (error2) => {
        triggerHandlers("fetch", {
          ...handlerData,
          endTimestamp: timestampInSeconds() * 1e3,
          error: error2
        });
        if (isError(error2) && error2.stack === void 0) setFetchErrorStack(error2, virtualError.stack);
        else if (isBrowser() && isNativeFunction(target) && isError(error2) && error2.name === "TypeError") addNonEnumerableProperty(error2, "__sentry_fetch_frame__", true);
        const enhanceOption = getClient()?.getOptions().enhanceFetchErrorMessages ?? "always";
        if (enhanceOption !== false && isError(error2) && error2.name === "TypeError" && (error2.message === "Failed to fetch" || error2.message === "Load failed" || error2.message === "NetworkError when attempting to fetch resource.")) try {
          const hostname = new URL(handlerData.fetchData.url, GLOBAL_OBJ.location?.href).host;
          if (hostname) {
            if (enhanceOption === "always") error2.message = `${error2.message} (${hostname})`;
            else setFetchErrorUrlHost(error2, hostname);
          }
        } catch {
        }
        throw error2;
      });
    } });
  });
}
__name(instrumentFetch, "instrumentFetch");
function hasProp(obj, prop) {
  return isObjectLike(obj) && !!obj[prop];
}
__name(hasProp, "hasProp");
function getUrlFromResource(resource) {
  if (typeof resource === "string") return resource;
  if (!resource) return "";
  if (hasProp(resource, "url")) return resource.url;
  if (resource.toString) return resource.toString();
  return "";
}
__name(getUrlFromResource, "getUrlFromResource");
function parseFetchArgs(fetchArgs) {
  if (fetchArgs.length === 0) return {
    method: "GET",
    url: ""
  };
  if (fetchArgs.length === 2) {
    const [resource, options] = fetchArgs;
    return {
      url: getUrlFromResource(resource),
      method: hasProp(options, "method") ? String(options.method).toUpperCase() : isRequest(resource) && hasProp(resource, "method") ? String(resource.method).toUpperCase() : "GET"
    };
  }
  const arg = fetchArgs[0];
  return {
    url: getUrlFromResource(arg),
    method: hasProp(arg, "method") ? String(arg.method).toUpperCase() : "GET"
  };
}
__name(parseFetchArgs, "parseFetchArgs");
function getHeadersFromFetchArgs(fetchArgs) {
  const [requestArgument, optionsArgument] = fetchArgs;
  try {
    if (typeof optionsArgument === "object" && optionsArgument !== null && "headers" in optionsArgument && optionsArgument.headers) return new Headers(optionsArgument.headers);
    if (isRequest(requestArgument)) return new Headers(requestArgument.headers);
  } catch {
  }
}
__name(getHeadersFromFetchArgs, "getHeadersFromFetchArgs");
function getBreadcrumbLogLevelFromHttpStatusCode(statusCode) {
  if (statusCode === void 0) return;
  else if (statusCode >= 400 && statusCode < 500) return "warning";
  else if (statusCode >= 500) return "error";
  else return;
}
__name(getBreadcrumbLogLevelFromHttpStatusCode, "getBreadcrumbLogLevelFromHttpStatusCode");
var LRUMap = class {
  static {
    __name(this, "LRUMap");
  }
  constructor(_maxSize) {
    this._maxSize = _maxSize;
    this._cache = /* @__PURE__ */ new Map();
  }
  /** Get the current size of the cache */
  get size() {
    return this._cache.size;
  }
  /** Get an entry or undefined if it was not in the cache. Re-inserts to update the recently used order */
  get(key) {
    const value = this._cache.get(key);
    if (value === void 0) return;
    this._cache.delete(key);
    this._cache.set(key, value);
    return value;
  }
  /** Insert an entry and evict an older entry if we've reached maxSize */
  set(key, value) {
    this._cache.delete(key);
    if (this._cache.size >= this._maxSize) {
      const nextKey = this._cache.keys().next().value;
      this._cache.delete(nextKey);
    }
    this._cache.set(key, value);
  }
  /** Remove an entry and return the entry if it was in the cache */
  remove(key) {
    const value = this._cache.get(key);
    if (value) this._cache.delete(key);
    return value;
  }
  /** Clear all entries */
  clear() {
    this._cache.clear();
  }
  /** Get all the keys */
  keys() {
    return Array.from(this._cache.keys());
  }
  /** Get all the values */
  values() {
    const values = [];
    this._cache.forEach((value) => values.push(value));
    return values;
  }
};
function createFetchIntegration({ name, spanOrigin }) {
  const spans = {};
  const configs = /* @__PURE__ */ new WeakMap();
  const integration = /* @__PURE__ */ __name(((options = {}) => {
    return {
      name,
      setupOnce() {
        addFetchInstrumentationHandler((handlerData) => {
          const client = getClient();
          const config = client && configs.get(client);
          if (!client || !config) return;
          if (isTracingSuppressed() || isSentryRequestUrl(handlerData.fetchData.url, client)) return;
          const { propagateTraceparent } = client.getOptions();
          instrumentFetchRequest(handlerData, config.shouldCreateSpan, config.shouldAttachTraceData, spans, {
            spanOrigin,
            propagateTraceparent
          });
          if (config.breadcrumbs) createBreadcrumb(handlerData, client);
        });
      },
      setup(client) {
        configs.set(client, resolveConfig(client, options));
      }
    };
  }), "integration");
  return /* @__PURE__ */ defineIntegration(integration);
}
__name(createFetchIntegration, "createFetchIntegration");
function resolveConfig(client, options) {
  const { breadcrumbs = true, shouldCreateSpanForRequest, tracePropagation = true } = options;
  const createSpanUrlMap = new LRUMap(100);
  const headersUrlMap = new LRUMap(100);
  return {
    breadcrumbs,
    shouldCreateSpan(url) {
      if (shouldCreateSpanForRequest === void 0) return true;
      const cachedDecision = createSpanUrlMap.get(url);
      if (cachedDecision !== void 0) return cachedDecision;
      const decision = shouldCreateSpanForRequest(url);
      createSpanUrlMap.set(url, decision);
      return decision;
    },
    shouldAttachTraceData(url) {
      if (!tracePropagation) return false;
      return shouldPropagateTraceForUrl(url, client.getOptions().tracePropagationTargets, headersUrlMap);
    }
  };
}
__name(resolveConfig, "resolveConfig");
function createBreadcrumb(handlerData, client) {
  const { startTimestamp, endTimestamp } = handlerData;
  if (!endTimestamp) return;
  const url = handlerData.fetchData.url;
  const isDataUrl = url.startsWith("data:");
  const parsedUrl = url && !isDataUrl ? parseStringToURLObject(url) : void 0;
  const breadcrumbData = {
    method: handlerData.fetchData.method,
    [gl]: handlerData.fetchData.method,
    url: isDataUrl ? stripDataUrlContent(url) : parsedUrl ? getSanitizedUrlStringFromUrlObject(parsedUrl) : "",
    [e_]: filterCollectedUrlQuery(getUrlQuery(parsedUrl?.search), client),
    [jy]: filterCollectedUrlFragment(getUrlFragment(parsedUrl?.hash), client)
  };
  if (handlerData.error) {
    const hint = {
      data: handlerData.error,
      input: handlerData.args,
      startTimestamp,
      endTimestamp
    };
    addBreadcrumb({
      category: "fetch",
      data: breadcrumbData,
      level: "error",
      type: "http"
    }, hint);
  } else {
    const response = handlerData.response;
    breadcrumbData.request_body_size = handlerData.fetchData.request_body_size;
    breadcrumbData.response_body_size = handlerData.fetchData.response_body_size;
    breadcrumbData.status_code = response?.status;
    const hint = {
      input: handlerData.args,
      response,
      startTimestamp,
      endTimestamp
    };
    addBreadcrumb({
      category: "fetch",
      data: breadcrumbData,
      type: "http",
      level: getBreadcrumbLogLevelFromHttpStatusCode(breadcrumbData.status_code)
    }, hint);
  }
}
__name(createBreadcrumb, "createBreadcrumb");

// ../../node_modules/@sentry/core/build/esm/index.js
function initAndBind(clientClass, options) {
  if (options.debug === true) {
    if (DEBUG_BUILD) debug.enable();
    else consoleSandbox(() => {
      console.warn("[Sentry] Cannot initialize SDK with `debug` option using a non-debug bundle.");
    });
  }
  warnIfClientIsActive();
  getCurrentScope().update(options.initialScope);
  const client = new clientClass(options);
  setCurrentClient(client);
  client.init();
  return client;
}
__name(initAndBind, "initAndBind");
function warnIfClientIsActive() {
  const client = getClient();
  if (client && !isClientClosed(client)) consoleSandbox(() => {
    console.warn("[Sentry] `Sentry.init()` was called more than once. The new client replaces the active client, but the active client is not closed, so state from both can mix. Call `Sentry.init()` only once, or call `await Sentry.close()` before you call it again.");
  });
}
__name(warnIfClientIsActive, "warnIfClientIsActive");
function setCurrentClient(client) {
  getCurrentScope().setClient(client);
}
__name(setCurrentClient, "setCurrentClient");
var SKIPPED_AI_PROVIDERS = /* @__PURE__ */ new Set();
function _INTERNAL_shouldSkipAiProviderWrapping(module2) {
  return SKIPPED_AI_PROVIDERS.has(module2);
}
__name(_INTERNAL_shouldSkipAiProviderWrapping, "_INTERNAL_shouldSkipAiProviderWrapping");
function _INTERNAL_clearAiProviderSkips() {
  SKIPPED_AI_PROVIDERS.clear();
  DEBUG_BUILD && debug.log("Cleared AI provider skip registrations");
}
__name(_INTERNAL_clearAiProviderSkips, "_INTERNAL_clearAiProviderSkips");
var FALSY_ENV_VALUES = /* @__PURE__ */ new Set([
  "false",
  "f",
  "n",
  "no",
  "off",
  "0"
]);
var TRUTHY_ENV_VALUES = /* @__PURE__ */ new Set([
  "true",
  "t",
  "y",
  "yes",
  "on",
  "1"
]);
function envToBool(value, options) {
  const normalized = String(value).toLowerCase();
  if (FALSY_ENV_VALUES.has(normalized)) return false;
  if (TRUTHY_ENV_VALUES.has(normalized)) return true;
  return options?.strict ? null : Boolean(value);
}
__name(envToBool, "envToBool");
function uniq(input) {
  return Array.from(new Set(input));
}
__name(uniq, "uniq");
function captureOptionsSetByUser(options) {
  if (options._metadata?.optionsSetByUser) return options;
  const { integrations } = options;
  const metadata = {
    ...options._metadata,
    optionsSetByUser: Object.keys(options).filter((key) => key !== "_metadata").sort()
  };
  if (Array.isArray(integrations)) metadata.integrationsSetByUser = uniq(integrations.map((integration) => integration.name));
  return {
    ...options,
    _metadata: metadata,
    ...typeof integrations === "function" && { integrations: /* @__PURE__ */ __name((defaults) => {
      const passedIn = new Set(defaults);
      const result = integrations(defaults);
      const resolved = Array.isArray(result) ? result : [result];
      const resolvedNames = /* @__PURE__ */ new Set();
      const setByUser = /* @__PURE__ */ new Set();
      for (const integration of resolved) {
        resolvedNames.add(integration.name);
        if (!passedIn.has(integration) && !integration.isDefaultInstance) setByUser.add(integration.name);
      }
      const removed = /* @__PURE__ */ new Set();
      for (const integration of passedIn) if (!resolvedNames.has(integration.name)) removed.add(integration.name);
      metadata.integrationsSetByUser = Array.from(setByUser);
      if (removed.size) metadata.removedDefaultIntegrations = Array.from(removed).sort();
      return resolved;
    }, "integrations") }
  };
}
__name(captureOptionsSetByUser, "captureOptionsSetByUser");
function applySdkMetadata(options, name, names = [name], source = "npm") {
  const sdk = (options._metadata = options._metadata || {}).sdk = options._metadata.sdk || {};
  if (!sdk.name) {
    sdk.name = `sentry.javascript.${name}`;
    sdk.packages = names.map((name2) => ({
      name: `${source}:@sentry/${name2}`,
      version: SDK_VERSION
    }));
    sdk.version = SDK_VERSION;
  }
}
__name(applySdkMetadata, "applySdkMetadata");
function getTraceServerTimingHeader(traceData) {
  return Object.entries(traceData || getTraceData()).filter(([, value]) => value).map(([key, value]) => `${key};desc="${value}"`).join(", ");
}
__name(getTraceServerTimingHeader, "getTraceServerTimingHeader");
var CDN_CACHE_CONTROL_HEADERS = [
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "vercel-cdn-cache-control",
  "surrogate-control"
];
function isSharedCacheable(getHeader) {
  for (const name of CDN_CACHE_CONTROL_HEADERS) {
    const value = getHeader(name);
    if (value !== void 0 && sharedCachingVerdict(value.toLowerCase()) === true) return true;
  }
  const verdict = sharedCachingVerdict(getHeader("cache-control")?.toLowerCase() ?? "");
  if (verdict !== void 0) return verdict;
  const expires = getHeader("expires");
  return expires !== void 0 && Date.parse(expires) > safeDateNow();
}
__name(isSharedCacheable, "isSharedCacheable");
function sharedCachingVerdict(directives) {
  if (/\b(?:no-store|private)\b/.test(directives)) return false;
  if (/\b(?:stale-while-revalidate|stale-if-error)\s*=\s*[1-9]/.test(directives)) return true;
  const sharedMaxAge = directives.match(/\bs-maxage\s*=\s*(\d+)/)?.[1];
  if (sharedMaxAge !== void 0) return Number(sharedMaxAge) > 0;
  if (/\bpublic\b/.test(directives)) return true;
  const maxAge = directives.match(/\bmax-age\s*=\s*(\d+)/)?.[1];
  if (maxAge !== void 0) return Number(maxAge) > 0;
}
__name(sharedCachingVerdict, "sharedCachingVerdict");
var SPAN_KIND_NUMBER_TO_NAME = {
  [0]: void 0,
  [1]: "server",
  [2]: "client",
  [3]: "producer",
  [4]: "consumer"
};
function spanKindToName(kind) {
  return SPAN_KIND_NUMBER_TO_NAME[kind];
}
__name(spanKindToName, "spanKindToName");
var INTEGRATION_NAME$12 = "FunctionToString";
var SETUP_CLIENTS = /* @__PURE__ */ new WeakMap();
var _functionToStringIntegration = /* @__PURE__ */ __name((() => {
  return {
    name: INTEGRATION_NAME$12,
    setupOnce() {
      const originalFunctionToString = Function.prototype.toString;
      const callOriginalFunctionToString = Function.prototype.call.bind(originalFunctionToString);
      const hasOwnProperty = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
      try {
        Function.prototype.toString = function() {
          let unwrappedFunction;
          try {
            if (SETUP_CLIENTS.has(getClient()) && hasOwnProperty(this, "__sentry_original__")) unwrappedFunction = getOriginalFunction(this);
          } catch {
          }
          return callOriginalFunctionToString(unwrappedFunction ?? this);
        };
      } catch {
      }
    },
    setup(client) {
      SETUP_CLIENTS.set(client, true);
    }
  };
}), "_functionToStringIntegration");
var functionToStringIntegration = /* @__PURE__ */ defineIntegration(_functionToStringIntegration);
var DEFAULT_IGNORE_ERRORS = [
  /^Script error\.?$/,
  /^Javascript error: Script error\.? on line 0$/,
  /^ResizeObserver loop completed with undelivered notifications.$/,
  /^Cannot redefine property: googletag$/,
  /^Can't find variable: gmo$/,
  /^undefined is not an object \(evaluating 'a\.[A-Z]'\)$/,
  /can't redefine non-configurable property "solana"/,
  /vv\(\)\.getRestrictions is not a function/,
  /Can't find variable: _AutofillCallbackHandler/,
  /Object Not Found Matching Id:\d+, MethodName:simulateEvent/,
  /Java exception was raised during method invocation$/,
  /Java object is gone$/
];
var INTEGRATION_NAME$11 = "EventFilters";
var eventFiltersIntegration = /* @__PURE__ */ defineIntegration((options = {}) => {
  let mergedOptions;
  return {
    name: INTEGRATION_NAME$11,
    setup(client) {
      mergedOptions = _mergeOptions(options, client.getOptions());
    },
    processEvent(event, _hint, client) {
      if (!mergedOptions) mergedOptions = _mergeOptions(options, client.getOptions());
      return _shouldDropEvent(event, mergedOptions) ? null : event;
    }
  };
});
function _mergeOptions(internalOptions = {}, clientOptions = {}) {
  return {
    allowUrls: [...internalOptions.allowUrls || [], ...clientOptions.allowUrls || []],
    denyUrls: [...internalOptions.denyUrls || [], ...clientOptions.denyUrls || []],
    ignoreErrors: [
      ...internalOptions.ignoreErrors || [],
      ...clientOptions.ignoreErrors || [],
      ...internalOptions.disableErrorDefaults ? [] : DEFAULT_IGNORE_ERRORS
    ],
    ignoreTransactions: [...internalOptions.ignoreTransactions || [], ...clientOptions.ignoreTransactions || []]
  };
}
__name(_mergeOptions, "_mergeOptions");
function _shouldDropEvent(event, options) {
  if (!event.type) {
    if (_isIgnoredError(event, options.ignoreErrors)) {
      DEBUG_BUILD && debug.warn(`Event dropped due to being matched by \`ignoreErrors\` option.
Event: ${getEventDescription(event)}`);
      return true;
    }
    if (_isUselessError(event)) {
      DEBUG_BUILD && debug.warn(`Event dropped due to not having an error message, error type or stacktrace.
Event: ${getEventDescription(event)}`);
      return true;
    }
    if (_isDeniedUrl(event, options.denyUrls)) {
      DEBUG_BUILD && debug.warn(`Event dropped due to being matched by \`denyUrls\` option.
Event: ${getEventDescription(event)}.
Url: ${_getEventFilterUrl(event)}`);
      return true;
    }
    if (!_isAllowedUrl(event, options.allowUrls)) {
      DEBUG_BUILD && debug.warn(`Event dropped due to not being matched by \`allowUrls\` option.
Event: ${getEventDescription(event)}.
Url: ${_getEventFilterUrl(event)}`);
      return true;
    }
  } else if (event.type === "transaction") {
    if (_isIgnoredTransaction(event, options.ignoreTransactions)) {
      DEBUG_BUILD && debug.warn(`Event dropped due to being matched by \`ignoreTransactions\` option.
Event: ${getEventDescription(event)}`);
      return true;
    }
  }
  return false;
}
__name(_shouldDropEvent, "_shouldDropEvent");
function _isIgnoredError(event, ignoreErrors) {
  if (!ignoreErrors?.length) return false;
  return getPossibleEventMessages(event).some((message2) => stringMatchesSomePattern(message2, ignoreErrors));
}
__name(_isIgnoredError, "_isIgnoredError");
function _isIgnoredTransaction(event, ignoreTransactions) {
  if (!ignoreTransactions?.length) return false;
  const name = event.transaction;
  return name ? stringMatchesSomePattern(name, ignoreTransactions) : false;
}
__name(_isIgnoredTransaction, "_isIgnoredTransaction");
function _isDeniedUrl(event, denyUrls) {
  if (!denyUrls?.length) return false;
  const url = _getEventFilterUrl(event);
  return !url ? false : stringMatchesSomePattern(url, denyUrls);
}
__name(_isDeniedUrl, "_isDeniedUrl");
function _isAllowedUrl(event, allowUrls) {
  if (!allowUrls?.length) return true;
  const url = _getEventFilterUrl(event);
  return !url ? true : stringMatchesSomePattern(url, allowUrls);
}
__name(_isAllowedUrl, "_isAllowedUrl");
function _getLastValidUrl(frames = []) {
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    if (frame && frame.filename !== "<anonymous>" && frame.filename !== "[native code]") return frame.filename || null;
  }
  return null;
}
__name(_getLastValidUrl, "_getLastValidUrl");
function _getEventFilterUrl(event) {
  try {
    const frames = [...event.exception?.values ?? []].reverse().find((value) => value.mechanism?.parent_id === void 0 && value.stacktrace?.frames?.length)?.stacktrace?.frames;
    return frames ? _getLastValidUrl(frames) : null;
  } catch {
    DEBUG_BUILD && debug.error(`Cannot extract url for event ${getEventDescription(event)}`);
    return null;
  }
}
__name(_getEventFilterUrl, "_getEventFilterUrl");
function _isUselessError(event) {
  if (!event.exception?.values?.length) return false;
  return !event.message && !event.exception.values.some((value) => value.stacktrace || value.type && value.type !== "Error" || value.value);
}
__name(_isUselessError, "_isUselessError");
function applyAggregateErrorsToEvent(exceptionFromErrorImplementation, parser, key, limit, event, hint) {
  if (!event.exception?.values || !hint || !isError(hint.originalException)) return;
  const originalException = event.exception.values.length > 0 ? event.exception.values[event.exception.values.length - 1] : void 0;
  if (originalException) event.exception.values = aggregateExceptionsFromError(exceptionFromErrorImplementation, parser, limit, hint.originalException, key, event.exception.values, originalException, 0);
}
__name(applyAggregateErrorsToEvent, "applyAggregateErrorsToEvent");
function aggregateExceptionsFromError(exceptionFromErrorImplementation, parser, limit, error2, key, prevExceptions, exception, exceptionId) {
  if (prevExceptions.length >= limit + 1) return prevExceptions;
  let newExceptions = [...prevExceptions];
  if (isError(error2[key])) {
    applyExceptionGroupFieldsForParentException(exception, exceptionId, error2);
    const newException = exceptionFromErrorImplementation(parser, error2[key]);
    const newExceptionId = newExceptions.length;
    applyExceptionGroupFieldsForChildException(newException, key, newExceptionId, exceptionId);
    newExceptions = aggregateExceptionsFromError(exceptionFromErrorImplementation, parser, limit, error2[key], key, [newException, ...newExceptions], newException, newExceptionId);
  }
  if (isExceptionGroup(error2)) error2.errors.forEach((childError, i) => {
    if (newExceptions.length < limit + 1 && isError(childError)) {
      applyExceptionGroupFieldsForParentException(exception, exceptionId, error2);
      const newException = exceptionFromErrorImplementation(parser, childError);
      const newExceptionId = newExceptions.length;
      applyExceptionGroupFieldsForChildException(newException, `errors[${i}]`, newExceptionId, exceptionId);
      newExceptions = aggregateExceptionsFromError(exceptionFromErrorImplementation, parser, limit, childError, key, [newException, ...newExceptions], newException, newExceptionId);
    }
  });
  if (isSuppressedError(error2)) ["error", "suppressed"].forEach((property) => {
    const childError = error2[property];
    if (newExceptions.length < limit + 1 && isError(childError)) {
      applyExceptionGroupFieldsForParentException(exception, exceptionId, error2);
      const newException = exceptionFromErrorImplementation(parser, childError);
      const newExceptionId = newExceptions.length;
      applyExceptionGroupFieldsForChildException(newException, property, newExceptionId, exceptionId);
      newExceptions = aggregateExceptionsFromError(exceptionFromErrorImplementation, parser, limit, childError, key, [newException, ...newExceptions], newException, newExceptionId);
    }
  });
  return newExceptions;
}
__name(aggregateExceptionsFromError, "aggregateExceptionsFromError");
function isExceptionGroup(error2) {
  return Array.isArray(error2.errors);
}
__name(isExceptionGroup, "isExceptionGroup");
function isSuppressedError(error2) {
  return "error" in error2 && "suppressed" in error2;
}
__name(isSuppressedError, "isSuppressedError");
function applyExceptionGroupFieldsForParentException(exception, exceptionId, error2) {
  exception.mechanism = {
    handled: true,
    type: "auto.core.linked_errors",
    ...isExceptionGroup(error2) && { is_exception_group: true },
    ...exception.mechanism,
    exception_id: exceptionId
  };
}
__name(applyExceptionGroupFieldsForParentException, "applyExceptionGroupFieldsForParentException");
function applyExceptionGroupFieldsForChildException(exception, source, exceptionId, parentId) {
  exception.mechanism = {
    handled: true,
    ...exception.mechanism,
    type: "chained",
    source,
    exception_id: exceptionId,
    parent_id: parentId
  };
}
__name(applyExceptionGroupFieldsForChildException, "applyExceptionGroupFieldsForChildException");
var DEFAULT_KEY = "cause";
var DEFAULT_LIMIT$1 = 5;
var INTEGRATION_NAME$10 = "LinkedErrors";
var _linkedErrorsIntegration = /* @__PURE__ */ __name(((options = {}) => {
  const limit = options.limit || DEFAULT_LIMIT$1;
  const key = options.key || DEFAULT_KEY;
  return {
    name: INTEGRATION_NAME$10,
    preprocessEvent(event, hint, client) {
      const options2 = client.getOptions();
      applyAggregateErrorsToEvent(exceptionFromError, options2.stackParser, key, limit, event, hint);
    }
  };
}), "_linkedErrorsIntegration");
var linkedErrorsIntegration = /* @__PURE__ */ defineIntegration(_linkedErrorsIntegration);
var LOCAL_IPS = ["127.0.0.1", "::1"];
var LOCAL_DOMAINS = ["127.0.0.1", "localhost"];
var HOST_HEADERS = ["host", "x-forwarded-host"];
function isLocalhostRequest(request, ipAddress) {
  if (ipAddress && LOCAL_IPS.includes(ipAddress)) return true;
  const url = request?.url ? parseStringToURLObject(request.url) : void 0;
  if (url && !isURLObjectRelative(url)) {
    if (url.protocol === "file:") return true;
    if (LOCAL_DOMAINS.some((domain) => hostMatchesOrIsSubdomainOf(url.hostname, domain))) return true;
  }
  const headers = request?.headers;
  if (headers) for (const [name, value] of Object.entries(headers)) {
    if (!HOST_HEADERS.includes(name.toLowerCase())) continue;
    const host = value?.split(":")[0];
    if (host && LOCAL_DOMAINS.includes(host)) return true;
  }
  return false;
}
__name(isLocalhostRequest, "isLocalhostRequest");
function hostMatchesOrIsSubdomainOf(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}
__name(hostMatchesOrIsSubdomainOf, "hostMatchesOrIsSubdomainOf");
var INTEGRATION_NAME$9 = "RequestData";
var _requestDataIntegration = /* @__PURE__ */ __name(((options = {}) => {
  function resolveRequestDataOptions(client) {
    const dataCollection = client.getDataCollectionOptions();
    const include = {
      cookies: options.include?.cookies ?? dataCollection.cookies !== false,
      data: options.include?.data ?? true,
      headers: options.include?.headers ?? dataCollection.httpHeaders.request !== false,
      ip: options.include?.ip ?? dataCollection.userInfo,
      query_string: options.include?.query_string ?? dataCollection.urlQueryParams !== false,
      url: options.include?.url ?? true
    };
    return {
      include,
      dataCollection: {
        ...dataCollection,
        cookies: resolveFilteringBehavior(include.cookies, dataCollection.cookies),
        httpHeaders: {
          ...dataCollection.httpHeaders,
          request: resolveFilteringBehavior(include.headers, dataCollection.httpHeaders.request)
        },
        urlQueryParams: resolveFilteringBehavior(include.query_string, dataCollection.urlQueryParams)
      }
    };
  }
  __name(resolveRequestDataOptions, "resolveRequestDataOptions");
  return {
    name: INTEGRATION_NAME$9,
    processEvent(event, _hint, client) {
      const { sdkProcessingMetadata = {} } = event;
      const { normalizedRequest, ipAddress } = sdkProcessingMetadata;
      if (!normalizedRequest) return event;
      const { include, dataCollection } = resolveRequestDataOptions(client);
      addNormalizedRequestDataToEvent(event, normalizedRequest, { ipAddress }, include, dataCollection);
      return event;
    },
    processSpan(span) {
      const { user, sdkProcessingMetadata } = getIsolationScope().getScopeData();
      safeSetSpanJSONAttributes(span, { [Ib]: isLocalhostSpan(sdkProcessingMetadata, user.ip_address) });
    },
    processSegmentSpan(span, client) {
      const { sdkProcessingMetadata = {} } = getIsolationScope().getScopeData();
      const { normalizedRequest, ipAddress } = sdkProcessingMetadata;
      if (!normalizedRequest) return;
      const { include, dataCollection } = resolveRequestDataOptions(client);
      addNormalizedRequestDataToSpan(span, normalizedRequest, ipAddress, include, dataCollection);
    }
  };
}), "_requestDataIntegration");
var localhostByRequest = /* @__PURE__ */ new WeakMap();
function isLocalhostSpan(sdkProcessingMetadata, scopeUserIpAddress) {
  const { normalizedRequest, ipAddress } = sdkProcessingMetadata;
  if (!normalizedRequest) return isLocalhostRequest(void 0, ipAddress || scopeUserIpAddress);
  const cached = localhostByRequest.get(normalizedRequest);
  if (cached !== void 0) return cached;
  const headers = normalizedRequest.headers;
  const isLocalhost = isLocalhostRequest(normalizedRequest, headers && getClientIPAddress(headers) || ipAddress || scopeUserIpAddress);
  localhostByRequest.set(normalizedRequest, isLocalhost);
  return isLocalhost;
}
__name(isLocalhostSpan, "isLocalhostSpan");
var requestDataIntegration = /* @__PURE__ */ defineIntegration(_requestDataIntegration);
function addNormalizedRequestDataToEvent(event, req, additionalData, include, dataCollection) {
  const requestData = extractNormalizedRequestData(req, include);
  if (requestData.cookies) requestData.cookies = filterKeyValueData(requestData.cookies, dataCollection.cookies, SENSITIVE_COOKIE_NAME_SNIPPETS);
  if (requestData.headers) requestData.headers = filterKeyValueData(requestData.headers, dataCollection.httpHeaders.request, SENSITIVE_HEADER_NAME_SNIPPETS);
  if (requestData.query_string) requestData.query_string = normalizeAndFilterQueryString(requestData.query_string, dataCollection.urlQueryParams);
  if (requestData.url) requestData.url = filterUrlQuery(requestData.url, dataCollection.urlQueryParams);
  event.request = {
    ...event.request,
    ...requestData
  };
  if (include.ip) {
    const ip = req.headers && getClientIPAddress(req.headers) || additionalData.ipAddress;
    if (ip) event.user = {
      ...event.user,
      ip_address: ip
    };
  }
}
__name(addNormalizedRequestDataToEvent, "addNormalizedRequestDataToEvent");
function addNormalizedRequestDataToSpan(span, normalizedRequest, ipAddress, include, dataCollection) {
  const requestData = extractNormalizedRequestData(normalizedRequest, include);
  const attributes = {};
  if (requestData.url) attributes[Fy] = filterUrlQuery(requestData.url, dataCollection.urlQueryParams);
  if (requestData.method) attributes[gl] = requestData.method;
  if (requestData.query_string) attributes[e_] = normalizeAndFilterQueryString(requestData.query_string, dataCollection.urlQueryParams);
  safeSetSpanJSONAttributes(span, attributes);
  if (include.cookies) {
    const cookieHeader = normalizedRequest.headers?.cookie;
    const cookiePairs = normalizedRequest.cookies ? Object.entries(normalizedRequest.cookies) : cookieHeader ? parseCookieHeader(cookieHeader, "cookie") : [];
    if (cookiePairs.length > 0) safeSetSpanJSONAttributes(span, { "http.request.header.cookie": filterCookiePairs(cookiePairs, dataCollection.cookies) });
  }
  if (requestData.headers) {
    const headerAttributes = httpHeadersToSpanAttributes(requestData.headers, dataCollection, "request");
    safeSetSpanJSONAttributes(span, headerAttributes);
  }
  if (requestData.data != null) {
    const serialized = typeof requestData.data === "string" ? requestData.data : JSON.stringify(requestData.data);
    if (serialized) safeSetSpanJSONAttributes(span, { [il]: serialized });
  }
  if (include.ip) {
    const ip = normalizedRequest.headers && getClientIPAddress(normalizedRequest.headers) || ipAddress || void 0;
    if (ip) safeSetSpanJSONAttributes(span, { [b_]: ip });
  }
}
__name(addNormalizedRequestDataToSpan, "addNormalizedRequestDataToSpan");
function extractNormalizedRequestData(normalizedRequest, include) {
  const requestData = {};
  const headers = { ...normalizedRequest.headers };
  if (include.headers) {
    requestData.headers = headers;
    if (!include.cookies) delete headers.cookie;
    if (!include.ip) {
      const ipHeaderNamesLower = new Set(ipHeaderNames.map((name) => name.toLowerCase()));
      for (const key of Object.keys(headers)) if (ipHeaderNamesLower.has(key.toLowerCase())) delete headers[key];
    }
  }
  requestData.method = normalizedRequest.method;
  if (include.url) requestData.url = normalizedRequest.url;
  if (include.cookies) requestData.cookies = normalizedRequest.cookies || (headers?.cookie ? cookiePairsToRecord(parseCookieHeader(headers.cookie, "cookie")) : void 0) || {};
  if (include.query_string) requestData.query_string = normalizedRequest.query_string;
  if (include.data) requestData.data = normalizedRequest.data;
  return requestData;
}
__name(extractNormalizedRequestData, "extractNormalizedRequestData");
function resolveFilteringBehavior(isIncluded, behavior) {
  return isIncluded && behavior === false ? true : behavior;
}
__name(resolveFilteringBehavior, "resolveFilteringBehavior");
function normalizeAndFilterQueryString(queryString, behavior) {
  const normalized = normalizeQueryString(queryString);
  return normalized ? filterQueryParams(normalized, behavior) : void 0;
}
__name(normalizeAndFilterQueryString, "normalizeAndFilterQueryString");
function normalizeQueryString(queryString) {
  if (typeof queryString === "string") return getUrlQuery(queryString);
  const pairs = Array.isArray(queryString) ? queryString : Object.entries(queryString);
  return new URLSearchParams(pairs).toString() || void 0;
}
__name(normalizeQueryString, "normalizeQueryString");
var _filter = /* @__PURE__ */ new Set([]);
function addConsoleInstrumentationHandler(handler) {
  const type = "console";
  const removeHandler = addHandler(type, handler);
  maybeInstrument(type, instrumentConsole);
  return removeHandler;
}
__name(addConsoleInstrumentationHandler, "addConsoleInstrumentationHandler");
function addConsoleInstrumentationFilter(filter) {
  for (const f of filter) _filter.add(f);
  return () => {
    for (const f of filter) _filter.delete(f);
  };
}
__name(addConsoleInstrumentationFilter, "addConsoleInstrumentationFilter");
var instrumentedLevels = /* @__PURE__ */ new Set();
function instrumentConsole() {
  if (!("console" in GLOBAL_OBJ)) return;
  CONSOLE_LEVELS.forEach(function(level) {
    if (instrumentedLevels.has(level) || !(level in GLOBAL_OBJ.console)) return;
    instrumentedLevels.add(level);
    fill(GLOBAL_OBJ.console, level, function(originalConsoleMethod) {
      originalConsoleMethods[level] = originalConsoleMethod;
      return function(...args) {
        const firstArg = args[0];
        const log2 = originalConsoleMethods[level];
        const isFiltered = _filter.size && typeof firstArg === "string" && stringMatchesSomePattern(firstArg, _filter);
        if (!isFiltered) triggerHandlers("console", {
          args,
          level
        });
        if (!isFiltered || DEBUG_BUILD && debug.isEnabled()) log2?.apply(GLOBAL_OBJ.console, args);
      };
    });
  });
}
__name(instrumentConsole, "instrumentConsole");
function severityLevelFromString(level) {
  return level === "warn" ? "warning" : [
    "fatal",
    "error",
    "warning",
    "log",
    "info",
    "debug"
  ].includes(level) ? level : "log";
}
__name(severityLevelFromString, "severityLevelFromString");
var INTEGRATION_NAME$7 = "Dedupe";
var _dedupeIntegration = /* @__PURE__ */ __name((() => {
  let previousSerializedEvent = [];
  return {
    name: INTEGRATION_NAME$7,
    processEvent(currentEvent) {
      if (currentEvent.type) return currentEvent;
      const serializedEvent = _serializeEvent(currentEvent);
      if (_isSameEvent(serializedEvent, previousSerializedEvent)) {
        DEBUG_BUILD && debug.warn("Event dropped due to being a duplicate of previously captured event.");
        return null;
      }
      previousSerializedEvent = serializedEvent;
      return currentEvent;
    }
  };
}), "_dedupeIntegration");
var dedupeIntegration = /* @__PURE__ */ defineIntegration(_dedupeIntegration);
function _isSameEvent(serializedEvent, previousSerializedEvent) {
  return serializedEvent.some((field, i) => field && field === previousSerializedEvent[i]);
}
__name(_isSameEvent, "_isSameEvent");
function _serializeEvent(event) {
  const exception = event.exception?.values?.[0];
  try {
    const fingerprintAndFrames = JSON.stringify([event.fingerprint, getFramesFromEvent(event)?.map((frame) => [
      frame.filename,
      frame.lineno,
      frame.colno,
      frame.function
    ])]);
    return [event.message ? JSON.stringify(event.message) + fingerprintAndFrames : void 0, exception ? JSON.stringify([exception.type, exception.value]) + fingerprintAndFrames : void 0];
  } catch {
    return [];
  }
}
__name(_serializeEvent, "_serializeEvent");
function createMetricContainerEnvelopeItem(items, inferUserData) {
  const inferSetting = inferUserData ? "auto" : "never";
  return [{
    type: "trace_metric",
    item_count: items.length,
    content_type: "application/vnd.sentry.items.trace-metric+json"
  }, {
    version: 2,
    ...isBrowser() && { ingest_settings: {
      infer_ip: inferSetting,
      infer_user_agent: inferSetting
    } },
    items
  }];
}
__name(createMetricContainerEnvelopeItem, "createMetricContainerEnvelopeItem");
function createMetricEnvelope(metrics2, metadata, tunnel, dsn, inferUserData) {
  const headers = {};
  if (metadata?.sdk) headers.sdk = {
    name: metadata.sdk.name,
    version: metadata.sdk.version
  };
  if (!!tunnel && !!dsn) headers.dsn = dsnToString(dsn);
  return createEnvelope(headers, [createMetricContainerEnvelopeItem(metrics2, inferUserData)]);
}
__name(createMetricEnvelope, "createMetricEnvelope");
function flushMetricsBuffer(client, maybeMetricBuffer) {
  const metricBuffer = maybeMetricBuffer ?? getMetricBuffer(client) ?? [];
  if (metricBuffer.length === 0) return;
  const clientOptions = client.getOptions();
  const envelope = createMetricEnvelope(metricBuffer, clientOptions._metadata, clientOptions.tunnel, client.getDsn(), client.getDataCollectionOptions().userInfo);
  _getBufferMap$1().set(client, []);
  client.emit("flushMetrics");
  client.sendEnvelope(envelope);
}
__name(flushMetricsBuffer, "flushMetricsBuffer");
function getMetricBuffer(client) {
  return _getBufferMap$1().get(client);
}
__name(getMetricBuffer, "getMetricBuffer");
function _getBufferMap$1() {
  return getGlobalSingleton("clientToMetricBufferMap", () => /* @__PURE__ */ new WeakMap());
}
__name(_getBufferMap$1, "_getBufferMap$1");
var splitPathRe = /^(\S+:\\|\/?)([\s\S]*?)((?:\.{1,2}|[^/\\]+?|)(\.[^./\\]*|))(?:[/\\]*)$/;
function splitPath(filename) {
  const truncated = filename.length > 1024 ? `<truncated>${filename.slice(-1024)}` : filename;
  const parts = splitPathRe.exec(truncated);
  return parts ? parts.slice(1) : [];
}
__name(splitPath, "splitPath");
function basename(path, ext) {
  let f = splitPath(path)[2] || "";
  if (ext && f.slice(ext.length * -1) === ext) f = f.slice(0, f.length - ext.length);
  return f;
}
__name(basename, "basename");
var INTEGRATION_NAME$2 = "Console";
var consoleIntegration = /* @__PURE__ */ defineIntegration((options = {}) => {
  const levels = new Set(options.levels || CONSOLE_LEVELS);
  return {
    name: INTEGRATION_NAME$2,
    setup(client) {
      const unsubscribe = addConsoleInstrumentationHandler(({ args, level }) => {
        if (getClient() !== client || !levels.has(level)) return;
        addConsoleBreadcrumb(level, args);
      });
      client.registerCleanup(unsubscribe);
      if (options.filter) {
        const unsubscribe2 = addConsoleInstrumentationFilter(options.filter);
        client.registerCleanup(unsubscribe2);
      }
    }
  };
});
function addConsoleBreadcrumb(level, args) {
  const breadcrumb = {
    category: "console",
    data: {
      arguments: args,
      logger: "console"
    },
    level: severityLevelFromString(level),
    message: formatConsoleArgs$1(args)
  };
  if (level === "assert") {
    if (args[0] === false) {
      const assertionArgs = args.slice(1);
      breadcrumb.message = assertionArgs.length > 0 ? `Assertion failed: ${formatConsoleArgs$1(assertionArgs)}` : "Assertion failed";
      breadcrumb.data.arguments = assertionArgs;
    } else return;
  }
  addBreadcrumb(breadcrumb, {
    input: args,
    level
  });
}
__name(addConsoleBreadcrumb, "addConsoleBreadcrumb");
function formatConsoleArgs$1(values) {
  return "util" in GLOBAL_OBJ && typeof GLOBAL_OBJ.util.format === "function" ? GLOBAL_OBJ.util.format(...values) : safeJoin(values, " ");
}
__name(formatConsoleArgs$1, "formatConsoleArgs$1");
var INTEGRATION_NAME$1 = "ConversationId";
var _conversationIdIntegration = /* @__PURE__ */ __name((() => {
  return {
    name: INTEGRATION_NAME$1,
    setup(client) {
      client.on("spanStart", (span) => {
        const scopeData = getCurrentScope().getScopeData();
        const isolationScopeData = getIsolationScope().getScopeData();
        const conversationId = scopeData.conversationId || isolationScopeData.conversationId;
        if (conversationId) {
          const { op, data: attributes, description: name } = spanToStaticSpanJSON(span);
          if (!op?.startsWith("gen_ai.") && !attributes["ai.operationId"] && !name?.startsWith("ai.")) return;
          span.setAttribute(Jr, conversationId);
        }
      });
    }
  };
}), "_conversationIdIntegration");
var conversationIdIntegration = /* @__PURE__ */ defineIntegration(_conversationIdIntegration);
function createLogContainerEnvelopeItem(items, inferUserData) {
  const inferSetting = inferUserData ? "auto" : "never";
  return [{
    type: "log",
    item_count: items.length,
    content_type: "application/vnd.sentry.items.log+json"
  }, {
    version: 2,
    ...isBrowser() && { ingest_settings: {
      infer_ip: inferSetting,
      infer_user_agent: inferSetting
    } },
    items
  }];
}
__name(createLogContainerEnvelopeItem, "createLogContainerEnvelopeItem");
function createLogEnvelope(logs, metadata, tunnel, dsn, inferUserData) {
  const headers = {};
  if (metadata?.sdk) headers.sdk = {
    name: metadata.sdk.name,
    version: metadata.sdk.version
  };
  if (!!tunnel && !!dsn) headers.dsn = dsnToString(dsn);
  return createEnvelope(headers, [createLogContainerEnvelopeItem(logs, inferUserData)]);
}
__name(createLogEnvelope, "createLogEnvelope");
function flushLogsBuffer(client, maybeLogBuffer) {
  const logBuffer = maybeLogBuffer ?? getLogBuffer(client) ?? [];
  if (logBuffer.length === 0) return;
  const clientOptions = client.getOptions();
  const envelope = createLogEnvelope(logBuffer, clientOptions._metadata, clientOptions.tunnel, client.getDsn(), client.getDataCollectionOptions().userInfo);
  _getBufferMap().set(client, []);
  client.emit("flushLogs");
  client.sendEnvelope(envelope);
}
__name(flushLogsBuffer, "flushLogsBuffer");
function getLogBuffer(client) {
  return _getBufferMap().get(client);
}
__name(getLogBuffer, "getLogBuffer");
function _getBufferMap() {
  return getGlobalSingleton("clientToLogBufferMap", () => /* @__PURE__ */ new WeakMap());
}
__name(_getBufferMap, "_getBufferMap");
var DEFAULT_ATTRIBUTES = { [Wb]: "auto.log.console" };

// ../../node_modules/@sentry/core/build/esm/server.js
var serversWrappedBeforeInit = /* @__PURE__ */ new Set();
function emitMcpServersWrappedBeforeInit(client) {
  for (const server of serversWrappedBeforeInit) client.emit("afterWrapMcpServer", server);
  serversWrappedBeforeInit.clear();
}
__name(emitMcpServersWrappedBeforeInit, "emitMcpServersWrappedBeforeInit");
function addUserAgentToTransportHeaders(options) {
  const sdkMetadata = options._metadata?.sdk;
  const sdkUserAgent = sdkMetadata?.name && sdkMetadata?.version ? `${sdkMetadata?.name}/${sdkMetadata?.version}` : void 0;
  options.transportOptions = {
    ...options.transportOptions,
    headers: {
      ...sdkUserAgent && { "user-agent": sdkUserAgent },
      ...options.transportOptions?.headers
    }
  };
}
__name(addUserAgentToTransportHeaders, "addUserAgentToTransportHeaders");
function applyServerTunnelDefaults(client) {
  const tunnelDefaults = getStoredTunnelDefaults();
  const options = client?.getOptions();
  const tunnelOptions = options?._managedTunnel ?? tunnelDefaults?.tunnel;
  const forward = client && (getClientTunnel(client)?.forward ?? tunnelDefaults?.forward);
  if (!client || !options || !tunnelOptions || !forward) return;
  const basePath = normalizeTunnelBasePath(tunnelDefaults?.basePath);
  const resolved = tunnelOptions.basePath === void 0 && !normalizeTunnelBasePath(tunnelOptions.path) && basePath ? {
    ...tunnelOptions,
    basePath
  } : tunnelOptions;
  options._managedTunnel = resolved;
  const { paths } = setServedTunnel(client, resolved, forward);
  const previousFilters = getClientTunnel(client)?.spanFilters ?? [];
  const spanFilters = getTunnelIgnoreSpanFilters(resolved, paths);
  options.ignoreSpans = [...(options.ignoreSpans ?? []).filter((filter) => !previousFilters.includes(filter)), ...spanFilters];
  setClientTunnel(client, { spanFilters });
}
__name(applyServerTunnelDefaults, "applyServerTunnelDefaults");
var ServerRuntimeClient = class extends Client {
  static {
    __name(this, "ServerRuntimeClient");
  }
  /**
  * Creates a new Edge SDK instance.
  * @param options Configuration options for this SDK.
  */
  constructor(options) {
    addUserAgentToTransportHeaders(options);
    if ((typeof __SENTRY_TRACING__ === "undefined" || __SENTRY_TRACING__) && options.traceLifecycle !== "static" && !options.integrations.some((i) => i.name === "SpanStreaming")) options.integrations.push(spanStreamingIntegration());
    super(options);
    this._disposeCallbacks = [];
    applyServerTunnelDefaults(this);
    this._setUpMetricsProcessing();
  }
  /**
  * @inheritDoc
  */
  init() {
    super.init();
    emitMcpServersWrappedBeforeInit(this);
  }
  /**
  * @inheritDoc
  */
  eventFromException(exception, hint) {
    const event = eventFromUnknownInput(this, this._options.stackParser, exception, hint);
    event.level = "error";
    return resolvedSyncPromise(event);
  }
  /**
  * @inheritDoc
  */
  eventFromMessage(message2, level = "info", hint) {
    return resolvedSyncPromise(eventFromMessage(this._options.stackParser, message2, level, hint, this._options.attachStacktrace));
  }
  /**
  * @inheritDoc
  */
  captureException(exception, hint, scope) {
    setCurrentRequestSessionErroredOrCrashed(hint);
    return super.captureException(exception, hint, scope);
  }
  /**
  * @inheritDoc
  */
  captureEvent(event, hint, scope) {
    if (!event.type && event.exception?.values && event.exception.values.length > 0) setCurrentRequestSessionErroredOrCrashed(hint);
    return super.captureEvent(event, hint, scope);
  }
  /**
  * Create a cron monitor check in and send it to Sentry.
  *
  * @param checkIn An object that describes a check in.
  * @param upsertMonitorConfig An optional object that describes a monitor config. Use this if you want
  * to create a monitor automatically when sending a check in.
  */
  captureCheckIn(checkIn, monitorConfig, scope) {
    const id2 = "checkInId" in checkIn && checkIn.checkInId ? checkIn.checkInId : uuid4();
    if (!this._isEnabled()) {
      DEBUG_BUILD && debug.warn("SDK not enabled, will not capture check-in.");
      return id2;
    }
    const { release, environment, tunnel } = this.getOptions();
    const serializedCheckIn = {
      check_in_id: id2,
      monitor_slug: checkIn.monitorSlug,
      status: checkIn.status,
      release,
      environment
    };
    if ("duration" in checkIn) serializedCheckIn.duration = checkIn.duration;
    if (monitorConfig) serializedCheckIn.monitor_config = {
      schedule: monitorConfig.schedule,
      checkin_margin: monitorConfig.checkinMargin,
      max_runtime: monitorConfig.maxRuntime,
      timezone: monitorConfig.timezone,
      failure_issue_threshold: monitorConfig.failureIssueThreshold,
      recovery_threshold: monitorConfig.recoveryThreshold
    };
    const [dynamicSamplingContext, traceContext] = _getTraceInfoFromScope(this, scope);
    if (traceContext) serializedCheckIn.contexts = { trace: traceContext };
    const envelope = createCheckInEnvelope(serializedCheckIn, dynamicSamplingContext, this.getSdkMetadata(), tunnel, this.getDsn());
    DEBUG_BUILD && debug.log("Sending checkin:", checkIn.monitorSlug, checkIn.status);
    this.sendEnvelope(envelope);
    return id2;
  }
  /**
  * @inheritDoc
  */
  registerCleanup(callback) {
    this._disposeCallbacks.push(callback);
  }
  /**
  * Disposes of the client and releases all resources.
  *
  * This method clears all internal state to allow the client to be garbage collected.
  * It clears hooks, event processors, integrations, transport, and other internal references.
  *
  * Call this method after flushing to allow the client to be garbage collected.
  * After calling dispose(), the client should not be used anymore.
  *
  * Subclasses should override this method to clean up their own resources and call `super.dispose()`.
  */
  dispose() {
    DEBUG_BUILD && debug.log("Disposing client...");
    for (const callback of this._disposeCallbacks) try {
      callback();
    } catch {
    }
    this._disposeCallbacks.length = 0;
    for (const hookName of Object.keys(this._hooks)) this._hooks[hookName]?.clear();
    this._hooks = {};
    this._eventProcessors.length = 0;
    this._integrations = {};
    this._outcomes = {};
    this._transport = void 0;
    this._promiseBuffer = makePromiseBuffer(64);
  }
  /**
  * @inheritDoc
  */
  _prepareEvent(event, hint, currentScope, isolationScope) {
    if (this._options.platform) event.platform = event.platform || this._options.platform;
    if (this._options.runtime) event.contexts = {
      ...event.contexts,
      runtime: event.contexts?.runtime || this._options.runtime
    };
    if (this._options.serverName) event.server_name = event.server_name || this._options.serverName;
    return super._prepareEvent(event, hint, currentScope, isolationScope);
  }
  /**
  * Process a server-side metric before it is captured.
  */
  _setUpMetricsProcessing() {
    this.on("processMetric", (metric) => {
      if (this._options.serverName) metric.attributes = {
        [zg]: this._options.serverName,
        ...metric.attributes
      };
    });
  }
};
function setCurrentRequestSessionErroredOrCrashed(eventHint) {
  const requestSession = getIsolationScope().getScopeData().sdkProcessingMetadata.requestSession;
  if (requestSession) {
    const isHandledException = eventHint?.mechanism?.handled ?? true;
    if (isHandledException && requestSession.status !== "crashed") requestSession.status = "errored";
    else if (!isHandledException) requestSession.status = "crashed";
  }
}
__name(setCurrentRequestSessionErroredOrCrashed, "setCurrentRequestSessionErroredOrCrashed");
function filenameIsInApp(filename, isNative = false) {
  return !(isNative || filename && !filename.startsWith("/") && !filename.match(/^[A-Z]:/) && !filename.startsWith(".") && !filename.match(/^[a-zA-Z]([a-zA-Z0-9.\-+])*:\/\//)) && filename !== void 0 && !filename.includes("node_modules/");
}
__name(filenameIsInApp, "filenameIsInApp");
function node(getModule2) {
  const FILENAME_MATCH = /^\s*[-]{4,}$/;
  const FULL_MATCH = /at (?:async )?(?:(?=.*\)\s*$)(.+?)\s+\()?(?:(.+):(\d+):(\d+)?|([^)]+))\)?/;
  const DATA_URI_MATCH = /at (?:async )?(.+?) \(data:(.*?),/;
  return (line) => {
    const dataUriMatch = line.match(DATA_URI_MATCH);
    if (dataUriMatch) return {
      filename: `<data:${dataUriMatch[2]}>`,
      function: dataUriMatch[1]
    };
    const lineMatch = line.match(FULL_MATCH);
    if (lineMatch) {
      let object;
      let method;
      let functionName;
      let typeName;
      let methodName;
      if (lineMatch[1]) {
        functionName = lineMatch[1];
        let methodStart = functionName.lastIndexOf(".");
        if (functionName[methodStart - 1] === ".") methodStart--;
        if (methodStart > 0) {
          object = functionName.slice(0, methodStart);
          method = functionName.slice(methodStart + 1);
          const objectEnd = object.indexOf(".Module");
          if (objectEnd > 0) {
            functionName = functionName.slice(objectEnd + 1);
            object = object.slice(0, objectEnd);
          }
        }
        typeName = void 0;
      }
      if (method) {
        typeName = object;
        methodName = method;
      }
      if (method === "<anonymous>") {
        methodName = void 0;
        functionName = void 0;
      }
      if (functionName === void 0) {
        methodName = methodName || "?";
        functionName = typeName ? `${typeName}.${methodName}` : methodName;
      }
      let filename = normalizeStackTracePath(lineMatch[2]);
      const isNative = lineMatch[5] === "native";
      if (!filename && lineMatch[5] && !isNative) filename = lineMatch[5];
      const maybeDecodedFilename = filename ? _safeDecodeURI(filename) : void 0;
      return {
        filename: maybeDecodedFilename ?? filename,
        module: maybeDecodedFilename && getModule2?.(maybeDecodedFilename),
        function: functionName,
        lineno: _parseIntOrUndefined(lineMatch[3]),
        colno: _parseIntOrUndefined(lineMatch[4]),
        in_app: filenameIsInApp(filename || "", isNative)
      };
    }
    if (line.match(FILENAME_MATCH)) return { filename: line };
  };
}
__name(node, "node");
function nodeStackLineParser(getModule2) {
  return [90, node(getModule2)];
}
__name(nodeStackLineParser, "nodeStackLineParser");
function _parseIntOrUndefined(input) {
  return parseInt(input || "", 10) || void 0;
}
__name(_parseIntOrUndefined, "_parseIntOrUndefined");
function _safeDecodeURI(filename) {
  try {
    return decodeURI(filename);
  } catch {
    return;
  }
}
__name(_safeDecodeURI, "_safeDecodeURI");
var FLUSHED_BY_RUNTIME = /* @__PURE__ */ Symbol.for("sentry.flushedByRuntime");
function setScopeFlushedByRuntime(scope) {
  if (scope === getDefaultIsolationScope()) return;
  scope.refs[FLUSHED_BY_RUNTIME] = true;
}
__name(setScopeFlushedByRuntime, "setScopeFlushedByRuntime");
var clientToRequestSessionAggregatesMap = /* @__PURE__ */ new WeakMap();
function startRequestSession(client, { requestIsolationScope, sessionFlushingDelayMS = 6e4 }) {
  requestIsolationScope.setSession();
  requestIsolationScope.setSDKProcessingMetadata({ requestSession: { status: "ok" } });
  client.emit("startRequestSession");
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const requestSession = requestIsolationScope.getScopeData().sdkProcessingMetadata.requestSession;
    if (client && requestSession) {
      DEBUG_BUILD && debug.log(`Recorded request session with status: ${requestSession.status}`);
      const roundedDate = new Date(safeDateNow());
      roundedDate.setSeconds(0, 0);
      const dateBucketKey = roundedDate.toISOString();
      const existingClientAggregate = clientToRequestSessionAggregatesMap.get(client);
      const bucket = existingClientAggregate?.[dateBucketKey] || {
        exited: 0,
        crashed: 0,
        errored: 0
      };
      bucket[{
        ok: "exited",
        crashed: "crashed",
        errored: "errored"
      }[requestSession.status]]++;
      if (existingClientAggregate) existingClientAggregate[dateBucketKey] = bucket;
      else {
        DEBUG_BUILD && debug.log("Opened new request session aggregate.");
        const newClientAggregate = { [dateBucketKey]: bucket };
        clientToRequestSessionAggregatesMap.set(client, newClientAggregate);
        const flushPendingClientAggregates = /* @__PURE__ */ __name(() => {
          clearTimeout(timeout);
          unregisterClientFlushHook();
          clientToRequestSessionAggregatesMap.delete(client);
          const aggregatePayload = Object.entries(newClientAggregate).map(([timestamp, value]) => ({
            started: timestamp,
            exited: value.exited,
            errored: value.errored,
            crashed: value.crashed
          }));
          client.sendSession({ aggregates: aggregatePayload });
        }, "flushPendingClientAggregates");
        const unregisterClientFlushHook = client.on("flush", () => {
          DEBUG_BUILD && debug.log("Sending request session aggregate due to client flush");
          flushPendingClientAggregates();
        });
        const timeout = setTimeout(() => {
          DEBUG_BUILD && debug.log("Sending request session aggregate due to flushing schedule");
          flushPendingClientAggregates();
        }, sessionFlushingDelayMS);
        safeUnref(timeout);
      }
    }
  };
}
__name(startRequestSession, "startRequestSession");
function isStaticAssetRequest(urlPath) {
  const path = stripUrlQueryAndFragment(urlPath);
  if (path.match(/\.(ico|png|jpg|jpeg|gif|svg|css|js|woff|woff2|ttf|eot|webp|avif)$/)) return true;
  if (path.match(/^\/(robots\.txt|sitemap\.xml|manifest\.json|browserconfig\.xml)$/)) return true;
  return false;
}
__name(isStaticAssetRequest, "isStaticAssetRequest");
function classifyResponseStreaming(res) {
  if (!res.body) return { isStreaming: false };
  const contentType = res.headers.get("content-type") ?? "";
  const contentLength = res.headers.get("content-length");
  if (/^text\/event-stream\b/i.test(contentType) || /^application\/(x-)?ndjson\b/i.test(contentType) || /^application\/stream\+json\b/i.test(contentType) || /^text\/(plain|x-component)\b/i.test(contentType) && !contentLength) return { isStreaming: true };
  return { isStreaming: false };
}
__name(classifyResponseStreaming, "classifyResponseStreaming");

// ../../node_modules/@sentry/server-utils/build/esm/chunks/exports.js
import { AsyncLocalStorage } from "node:async_hooks";

// ../../node_modules/@sentry/server-utils/build/esm/chunks/shared-ai~index~index.no-diagnostic-channels~index.request-handler~integrations/nitro/runtimePlugin.js
var DEBUG_BUILD2 = typeof __SENTRY_DEBUG__ === "undefined" || __SENTRY_DEBUG__;

// ../../node_modules/@sentry/server-utils/build/esm/chunks/shared-ai~index~index.no-diagnostic-channels.js
var BLOB_SUBSTITUTE = "[Blob substitute]";
var NON_INFERENCE_OPERATIONS = /* @__PURE__ */ new Set(["unknown"]);
function getGenAiSpanOp(operationName) {
  return NON_INFERENCE_OPERATIONS.has(operationName) ? Be : `gen_ai.${operationName}`;
}
__name(getGenAiSpanOp, "getGenAiSpanOp");
function resolveGenAiCallRecording(options, call) {
  const genAI = getClient()?.getDataCollectionOptions().genAI;
  return {
    recordInputs: resolveRecordingOption(options?.recordInputs, call) ?? genAI?.inputs ?? true,
    recordOutputs: resolveRecordingOption(options?.recordOutputs, call) ?? genAI?.outputs ?? true
  };
}
__name(resolveGenAiCallRecording, "resolveGenAiCallRecording");
function resolveRecordingOption(option, call) {
  if (typeof option !== "function") return option;
  try {
    const result = option(call);
    return result === void 0 ? void 0 : result === true;
  } catch (error2) {
    DEBUG_BUILD2 && debug.warn("[gen_ai] `recordInputs`/`recordOutputs` threw, not recording content", error2);
    return false;
  }
}
__name(resolveRecordingOption, "resolveRecordingOption");
function isReadableStream(value) {
  return isObjectLike(value) && typeof value.pipeThrough === "function" && typeof value.getReader === "function";
}
__name(isReadableStream, "isReadableStream");
function getTokenUsageAttributes(promptTokens, completionTokens, cacheCreationInputTokens, cacheReadInputTokens, totalTokens) {
  const attributes = {};
  if (typeof promptTokens === "number") attributes[po] = promptTokens;
  if (typeof cacheCreationInputTokens === "number") attributes[so] = cacheCreationInputTokens;
  if (typeof cacheReadInputTokens === "number") attributes[no] = cacheReadInputTokens;
  if (typeof completionTokens === "number") attributes[mo] = completionTokens;
  if (typeof totalTokens === "number") attributes[_o] = totalTokens;
  else if (typeof promptTokens === "number" || typeof completionTokens === "number") attributes[_o] = (typeof promptTokens === "number" ? promptTokens : 0) + (typeof completionTokens === "number" ? completionTokens : 0);
  return attributes;
}
__name(getTokenUsageAttributes, "getTokenUsageAttributes");
function mapObjectValues(record, fn2) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, isObjectLike(value) ? fn2(value, key) : value]));
}
__name(mapObjectValues, "mapObjectValues");
function setOutputMessagesAttribute$1(span, messages) {
  const serialized = (Array.isArray(messages) ? messages : [messages]).map(buildOutputMessage).filter((message2) => !!message2);
  if (serialized.length > 0) span.setAttribute(bn, JSON.stringify(serialized));
}
__name(setOutputMessagesAttribute$1, "setOutputMessagesAttribute$1");
function buildOutputMessage({ responseText, toolCalls, finishReason }) {
  const parts = [];
  if (typeof responseText === "string" && responseText.length > 0) parts.push({
    type: "text",
    content: responseText
  });
  if (Array.isArray(toolCalls)) for (const toolCall of toolCalls) {
    if (!toolCall || typeof toolCall !== "object") continue;
    const call = toolCall;
    const name = call.function?.name ?? call.name;
    const args = call.function?.arguments ?? call.arguments;
    parts.push({
      type: "tool_call",
      id: call.id,
      name,
      arguments: stringify(args ?? {}, String)
    });
  }
  if (parts.length === 0) return;
  return finishReason ? {
    role: "assistant",
    parts,
    finish_reason: finishReason
  } : {
    role: "assistant",
    parts
  };
}
__name(buildOutputMessage, "buildOutputMessage");
function getRequestSignal(requestOptions) {
  return isObjectLike(requestOptions) ? requestOptions.signal : void 0;
}
__name(getRequestSignal, "getRequestSignal");
function isCallerAbort(abortSignal) {
  return !!abortSignal?.aborted && abortSignal.reason?.name !== "TimeoutError";
}
__name(isCallerAbort, "isCallerAbort");
function getErrorStatus(abortSignal) {
  return {
    code: SPAN_STATUS_ERROR,
    message: isCallerAbort(abortSignal) ? "cancelled" : "internal_error"
  };
}
__name(getErrorStatus, "getErrorStatus");
function endStreamSpan(span, state, recordOutputs, beforeSpanEnd) {
  if (!span.isRecording()) return;
  const attrs = { [Gn]: true };
  if (state.responseId) attrs[Ln] = state.responseId;
  if (state.responseModel) attrs[Mn] = state.responseModel;
  Object.assign(attrs, getTokenUsageAttributes(state.promptTokens, state.completionTokens, state.cacheCreationInputTokens, state.cacheReadInputTokens, state.totalTokens));
  if (typeof state.reasoningOutputTokens === "number") attrs[yo] = state.reasoningOutputTokens;
  if (state.finishReasons.length) attrs[Dn] = JSON.stringify(state.finishReasons);
  if (recordOutputs && state.responseTexts.length) attrs[Bn] = state.responseTexts.join("");
  if (recordOutputs && state.toolCalls.length) attrs[Vn] = JSON.stringify(state.toolCalls);
  span.setAttributes(attrs);
  beforeSpanEnd?.();
  span.end();
}
__name(endStreamSpan, "endStreamSpan");
function extractSystemInstructions(messages) {
  if (!Array.isArray(messages)) return {
    systemInstructions: void 0,
    filteredMessages: messages
  };
  const systemMessageIndex = messages.findIndex((msg) => msg && typeof msg === "object" && "role" in msg && msg.role === "system");
  if (systemMessageIndex === -1) return {
    systemInstructions: void 0,
    filteredMessages: messages
  };
  const systemMessage = messages[systemMessageIndex];
  const systemContent = typeof systemMessage.content === "string" ? systemMessage.content : systemMessage.content !== void 0 ? JSON.stringify(systemMessage.content) : void 0;
  if (!systemContent) return {
    systemInstructions: void 0,
    filteredMessages: messages
  };
  return {
    systemInstructions: JSON.stringify([{
      type: "text",
      content: systemContent
    }]),
    filteredMessages: [...messages.slice(0, systemMessageIndex), ...messages.slice(systemMessageIndex + 1)]
  };
}
__name(extractSystemInstructions, "extractSystemInstructions");
function runGenAiSpanStart(hooks, span, call) {
  const onSpanStart = hooks.onSpanStart;
  if (onSpanStart && span.isRecording()) runGenAiSpanHook("onSpanStart", () => onSpanStart(span, call));
}
__name(runGenAiSpanStart, "runGenAiSpanStart");
function runGenAiSpanEnd(hooks, span, call, result) {
  const onSpanEnd = hooks.onSpanEnd;
  if (onSpanEnd && span.isRecording()) runGenAiSpanHook("onSpanEnd", () => onSpanEnd(span, call, result));
}
__name(runGenAiSpanEnd, "runGenAiSpanEnd");
function runGenAiSpanHook(name, hook) {
  try {
    hook();
  } catch (error2) {
    DEBUG_BUILD2 && debug.warn(`[gen_ai] \`${name}\` threw`, error2);
  }
}
__name(runGenAiSpanHook, "runGenAiSpanHook");
function getToolCallKey(toolCall, name, accumulator) {
  const { calls } = accumulator;
  const findById = /* @__PURE__ */ __name((id2) => {
    for (const [key, call] of calls) if (call.id === id2) return key;
  }, "findById");
  if (typeof toolCall.index === "number") {
    const key = accumulator.keyByIndex.get(toolCall.index) ?? `index-${toolCall.index}`;
    const known = toolCall.id ? findById(toolCall.id) : void 0;
    if (known !== void 0) {
      accumulator.keyByIndex.set(toolCall.index, known);
      return known;
    }
    const existingId = calls.get(key)?.id;
    if (existingId && toolCall.id && existingId !== toolCall.id) {
      const next = findById(toolCall.id) ?? `index-${toolCall.index}-${calls.size}`;
      accumulator.keyByIndex.set(toolCall.index, next);
      return next;
    }
    return key;
  }
  if (toolCall.id) {
    const known = findById(toolCall.id);
    if (known !== void 0) return known;
  }
  if (toolCall.id || name || accumulator.lastKey === void 0) return `no-index-${calls.size}`;
  return accumulator.lastKey;
}
__name(getToolCallKey, "getToolCallKey");
function recordTimeToFirstChunk(span) {
  const { attributes, start_timestamp } = spanToJSON(span);
  if (attributes[Yn] === void 0) span.setAttribute(Yn, timestampInSeconds() - start_timestamp);
}
__name(recordTimeToFirstChunk, "recordTimeToFirstChunk");
var GEN_AI_REQUEST_STREAM_ATTRIBUTE = "gen_ai.request.stream";
function getEvaluationInputMessages(request) {
  const { questions } = request;
  return stringify([{
    type: "evaluation",
    state: request.state,
    questions: isPlainObject(questions) ? mapObjectValues(questions, (question) => isYesNoType(question.type) ? {
      ...question,
      type: "noul"
    } : question) : questions
  }]);
}
__name(getEvaluationInputMessages, "getEvaluationInputMessages");
function getEvaluationOutputMessages(answers) {
  return stringify([{
    type: "evaluation",
    answers: isPlainObject(answers) ? mapObjectValues(answers, (answer) => {
      const { probability, ...rest } = answer;
      return isYesNoType(answer.type) && typeof probability === "number" ? {
        ...rest,
        type: "noul",
        noul: probability
      } : answer;
    }) : answers
  }]);
}
__name(getEvaluationOutputMessages, "getEvaluationOutputMessages");
function isYesNoType(type) {
  return type === "boolean" || type === "predicate";
}
__name(isYesNoType, "isYesNoType");
function addResponseAttributes$1(span, result, recordOutputs) {
  if (!isObjectLike(result)) return;
  if (typeof result.model === "string") span.setAttribute(Mn, result.model);
  const usage = isObjectLike(result.usage) ? result.usage : void 0;
  const inputTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : void 0;
  const outputTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : void 0;
  if (inputTokens !== void 0) span.setAttribute(po, inputTokens);
  if (outputTokens !== void 0) span.setAttribute(mo, outputTokens);
  if (inputTokens !== void 0 && outputTokens !== void 0) span.setAttribute(_o, inputTokens + outputTokens);
  if (recordOutputs && result.answers !== void 0) span.setAttribute(bn, getEvaluationOutputMessages(result.answers));
}
__name(addResponseAttributes$1, "addResponseAttributes$1");
function isInsidePiAiSpan() {
  const span = getActiveSpan();
  return !!span && spanToJSON(span).attributes[Wb] === "auto.ai.pi_ai";
}
__name(isInsidePiAiSpan, "isInsidePiAiSpan");
function isInsideTanstackAIModelSpan() {
  const span = getActiveSpan();
  if (!span) return false;
  const { attributes } = spanToJSON(span);
  return attributes[Wb] === "auto.ai.tanstack_ai" && attributes[Vb] !== getGenAiSpanOp("execute_tool");
}
__name(isInsideTanstackAIModelSpan, "isInsideTanstackAIModelSpan");
function shouldSkipAiProviderSpan(integrationName) {
  return _INTERNAL_shouldSkipAiProviderWrapping(integrationName) || isInsidePiAiSpan() || isInsideTanstackAIModelSpan();
}
__name(shouldSkipAiProviderSpan, "shouldSkipAiProviderSpan");
var WORKERS_AI_PROVIDER_NAME = "cloudflare.workers_ai";
var WORKERS_AI_ORIGIN = "auto.ai.cloudflare.workers_ai";
var WORKERS_AI_OPERATION_SPAN_OPS = {
  chat: oe,
  embeddings: se,
  decide: le,
  extract: De
};
var DECIDE_MODEL_PREFIXES = ["typesafe/jev", "@cf/cloudflare/clef"];
var EXTRACT_MODEL_PREFIXES = ["@cf/cloudflare/clairic"];
function getOperationName(model, inputs) {
  if (typeof model === "string" && DECIDE_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix))) return "decide";
  if (typeof model === "string" && EXTRACT_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix))) return "extract";
  if (inputs && typeof inputs === "object") {
    if ("messages" in inputs || "prompt" in inputs) return "chat";
    if ("text" in inputs) return "embeddings";
  }
  return "chat";
}
__name(getOperationName, "getOperationName");
function extractRequestAttributes(model, inputs, operationName) {
  const attributes = {
    [fn]: WORKERS_AI_PROVIDER_NAME,
    [un]: operationName,
    [Wb]: WORKERS_AI_ORIGIN,
    [In]: typeof model === "string" ? model : "unknown"
  };
  if (inputs && typeof inputs === "object") {
    const params = inputs;
    if (typeof params.temperature === "number") attributes[Nn] = params.temperature;
    if (typeof params.max_tokens === "number") attributes[Tn] = params.max_tokens;
    if (typeof params.top_p === "number") attributes[qn] = params.top_p;
    if (typeof params.top_k === "number") attributes[Cn] = params.top_k;
    if (typeof params.frequency_penalty === "number") attributes[Sn] = params.frequency_penalty;
    if (typeof params.presence_penalty === "number") attributes[On] = params.presence_penalty;
    if (params.stream === true) attributes[GEN_AI_REQUEST_STREAM_ATTRIBUTE] = true;
  }
  return attributes;
}
__name(extractRequestAttributes, "extractRequestAttributes");
function addRequestAttributes(span, inputs, operationName) {
  if (!inputs || typeof inputs !== "object") return;
  const params = inputs;
  if (operationName === "decide") {
    span.setAttribute(nn, getEvaluationInputMessages(inputs));
    return;
  }
  if (operationName === "extract") {
    const { model: _model, ...request } = inputs;
    for (const key of ["images", "documents"]) {
      const blobs = request[key];
      if (Array.isArray(blobs)) request[key] = blobs.map(() => BLOB_SUBSTITUTE);
    }
    span.setAttribute(nn, stringify([request]));
    return;
  }
  if (operationName === "embeddings") {
    const text3 = params.text;
    if (text3 == null || typeof text3 === "string" && text3.length === 0 || Array.isArray(text3) && text3.length === 0) return;
    span.setAttribute(sn, stringify(text3, String));
    return;
  }
  const src = params.messages ?? params.prompt;
  if (src == null || Array.isArray(src) && src.length === 0) return;
  const { systemInstructions, filteredMessages } = extractSystemInstructions(src);
  if (systemInstructions) span.setAttribute(jn, systemInstructions);
  span.setAttribute(nn, stringify(filteredMessages));
}
__name(addRequestAttributes, "addRequestAttributes");
function addResponseAttributes(span, result, recordOutputs, operationName) {
  if (operationName === "decide") {
    addResponseAttributes$1(span, isObjectLike(result) && isObjectLike(result.result) ? result.result : result, recordOutputs);
    return;
  }
  if (operationName === "extract") {
    addExtractResponseAttributes(span, result, recordOutputs);
    return;
  }
  if (!result || typeof result !== "object" || typeof Response !== "undefined" && result instanceof Response) return;
  const response = result;
  if (response.usage) span.setAttributes(getTokenUsageAttributes(response.usage.prompt_tokens, response.usage.completion_tokens));
  if (Array.isArray(response.choices)) {
    if (typeof response.id === "string") span.setAttribute(Ln, response.id);
    if (typeof response.model === "string") span.setAttribute(Mn, response.model);
    addChoicesResponseAttributes(span, response.choices, recordOutputs);
    return;
  }
  if (recordOutputs) {
    let responseText;
    if (typeof response.response === "string") {
      responseText = response.response;
      span.setAttribute(Bn, response.response);
    } else if (response.response != null) {
      responseText = JSON.stringify(response.response);
      span.setAttribute(Bn, responseText);
    }
    const toolCalls = Array.isArray(response.tool_calls) && response.tool_calls.length > 0 ? response.tool_calls : void 0;
    if (toolCalls) span.setAttribute(Vn, JSON.stringify(toolCalls));
    setOutputMessagesAttribute$1(span, {
      responseText,
      toolCalls
    });
  }
}
__name(addResponseAttributes, "addResponseAttributes");
function addChoicesResponseAttributes(span, choices, recordOutputs) {
  const finishReasons = choices.map((choice) => choice.finish_reason).filter((reason) => typeof reason === "string");
  if (finishReasons.length > 0) span.setAttribute(Dn, JSON.stringify(finishReasons));
  if (!recordOutputs) return;
  setOutputMessagesAttribute$1(span, choices.map(({ message: message2, finish_reason }) => ({
    responseText: typeof message2?.content === "string" ? message2.content : void 0,
    toolCalls: message2?.tool_calls,
    finishReason: typeof finish_reason === "string" ? finish_reason : void 0
  })));
}
__name(addChoicesResponseAttributes, "addChoicesResponseAttributes");
function addExtractResponseAttributes(span, body, recordOutputs) {
  if (!isObjectLike(body)) return;
  const { model, usage, ...response } = body;
  if (typeof model === "string") span.setAttribute(Mn, model);
  if (isObjectLike(usage)) span.setAttributes(getTokenUsageAttributes(typeof usage.input_tokens === "number" ? usage.input_tokens : void 0, typeof usage.output_tokens === "number" ? usage.output_tokens : void 0));
  if (recordOutputs) span.setAttribute(bn, stringify([response]));
}
__name(addExtractResponseAttributes, "addExtractResponseAttributes");
function accumulateStreamingToolCalls(toolCalls, accumulator) {
  for (const toolCall of toolCalls) {
    const name = toolCall.function?.name ?? toolCall.name;
    const args = toolCall.function?.arguments ?? toolCall.arguments;
    if (name == null && args == null) continue;
    const key = getToolCallKey(toolCall, name, accumulator);
    const existing = accumulator.calls.get(key);
    if (!existing) accumulator.calls.set(key, {
      index: toolCall.index,
      id: toolCall.id,
      type: toolCall.type,
      function: {
        name,
        arguments: args ?? ""
      }
    });
    else if (existing.function) {
      if (name && !existing.function.name) existing.function.name = name;
      if (args) existing.function.arguments = `${existing.function.arguments ?? ""}${args}`;
    }
    accumulator.lastKey = key;
  }
}
__name(accumulateStreamingToolCalls, "accumulateStreamingToolCalls");
function processLine(line, state, recordOutputs, toolCallAccumulator) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return false;
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return false;
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    return false;
  }
  if (parsed.usage) {
    if (typeof parsed.usage.prompt_tokens === "number") state.promptTokens = parsed.usage.prompt_tokens;
    if (typeof parsed.usage.completion_tokens === "number") state.completionTokens = parsed.usage.completion_tokens;
    if (typeof parsed.usage.total_tokens === "number") state.totalTokens = parsed.usage.total_tokens;
  }
  if (recordOutputs && typeof parsed.response === "string") state.responseTexts.push(parsed.response);
  if (recordOutputs && Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) state.toolCalls.push(...parsed.tool_calls);
  if (Array.isArray(parsed.choices)) {
    if (typeof parsed.id === "string") state.responseId = parsed.id;
    if (typeof parsed.model === "string") state.responseModel = parsed.model;
    for (const choice of parsed.choices) {
      if (recordOutputs && typeof choice.delta?.content === "string" && choice.delta.content) state.responseTexts.push(choice.delta.content);
      if (recordOutputs && Array.isArray(choice.delta?.tool_calls)) accumulateStreamingToolCalls(choice.delta.tool_calls, toolCallAccumulator);
      if (typeof choice.finish_reason === "string") state.finishReasons.push(choice.finish_reason);
    }
  }
  return !!(typeof parsed.response === "string" && parsed.response || Array.isArray(parsed.tool_calls) && parsed.tool_calls.length || parsed.choices?.some(({ delta }) => typeof delta?.content === "string" && delta.content || delta?.tool_calls?.length));
}
__name(processLine, "processLine");
function instrumentWorkersAiStream(stream, span, recordOutputs, abortSignal, beforeSpanEnd) {
  const reader = stream.getReader();
  const decoder2 = new TextDecoder();
  const state = {
    responseId: "",
    responseModel: "",
    finishReasons: [],
    responseTexts: [],
    toolCalls: [],
    promptTokens: void 0,
    completionTokens: void 0,
    totalTokens: void 0
  };
  const toolCallAccumulator = {
    calls: /* @__PURE__ */ new Map(),
    keyByIndex: /* @__PURE__ */ new Map()
  };
  let buffer = "";
  let spanEnded = false;
  const finish = /* @__PURE__ */ __name((result = {}) => {
    if (spanEnded) return;
    spanEnded = true;
    if (recordOutputs) {
      const accumulatedToolCalls = [...toolCallAccumulator.calls.values()];
      if (accumulatedToolCalls.length > 0) state.toolCalls.push(...accumulatedToolCalls);
      setOutputMessagesAttribute$1(span, {
        responseText: state.responseTexts.join(""),
        toolCalls: state.toolCalls,
        finishReason: state.finishReasons[0]
      });
    }
    endStreamSpan(span, state, recordOutputs, () => beforeSpanEnd?.(result));
  }, "finish");
  const flushBuffer = /* @__PURE__ */ __name((isDone) => {
    const lines = buffer.split("\n");
    buffer = isDone ? "" : lines.pop() ?? "";
    for (const line of lines) if (processLine(line, state, recordOutputs, toolCallAccumulator)) recordTimeToFirstChunk(span);
  }, "flushBuffer");
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder2.decode();
          flushBuffer(true);
          finish();
          controller.close();
          return;
        }
        buffer += decoder2.decode(value, { stream: true });
        flushBuffer(false);
        controller.enqueue(value);
      } catch (error2) {
        span.setStatus(getErrorStatus(abortSignal));
        finish({ error: error2 });
        controller.error(error2);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    }
  });
}
__name(instrumentWorkersAiStream, "instrumentWorkersAiStream");
var originalClients = /* @__PURE__ */ new WeakMap();
function instrumentRun(originalRun, context2, options) {
  return /* @__PURE__ */ __name(function instrumentedRun(...args) {
    if (shouldSkipAiProviderSpan("WorkersAI")) return originalRun.apply(context2, args);
    const [model, inputs, runOptions] = args;
    const operationName = getOperationName(model, inputs);
    const call = {
      operation: operationName,
      model,
      inputs,
      options: runOptions
    };
    const { recordInputs, recordOutputs } = resolveGenAiCallRecording(options, call);
    const requestAttributes = extractRequestAttributes(model, inputs, operationName);
    const modelName = typeof model === "string" && model ? model : "unknown";
    const abortSignal = getRequestSignal(runOptions);
    const client = getClient();
    const isStreamRequested = !!inputs && typeof inputs === "object" && inputs.stream === true;
    const returnsRawResponse = !!runOptions && typeof runOptions === "object" && (runOptions.returnRawResponse === true || runOptions.websocket === true);
    const spanConfig = {
      name: modelName !== "unknown" || !(client && hasSpanStreamingEnabled(client)) ? `${operationName} ${modelName}` : operationName,
      attributes: {
        [Vb]: WORKERS_AI_OPERATION_SPAN_OPS[operationName],
        ...requestAttributes
      }
    };
    if (isStreamRequested && !returnsRawResponse) return startSpanManual$1(spanConfig, (span) => {
      const handleError = /* @__PURE__ */ __name((error2) => {
        span.setStatus(getErrorStatus(abortSignal));
        runGenAiSpanEnd(options, span, call, { error: error2 });
        span.end();
        throw error2;
      }, "handleError");
      let originalResult;
      try {
        originalResult = originalRun.apply(context2, args);
      } catch (error2) {
        return handleError(error2);
      }
      if (recordInputs) addRequestAttributes(span, inputs, operationName);
      runGenAiSpanStart(options, span, call);
      return originalResult.then((result) => {
        if (isReadableStream(result)) return instrumentWorkersAiStream(result, span, recordOutputs, abortSignal, (streamResult) => runGenAiSpanEnd(options, span, call, streamResult));
        addResponseAttributes(span, result, recordOutputs, operationName);
        runGenAiSpanEnd(options, span, call, { response: result });
        span.end();
        return result;
      }, handleError);
    });
    return startSpan$1(spanConfig, (span) => {
      const originalResult = originalRun.apply(context2, args);
      if (recordInputs) addRequestAttributes(span, inputs, operationName);
      runGenAiSpanStart(options, span, call);
      return originalResult.then((result) => {
        if (!returnsRawResponse) addResponseAttributes(span, result, recordOutputs, operationName);
        runGenAiSpanEnd(options, span, call, { response: result });
        return result;
      }, (error2) => {
        span.setStatus(getErrorStatus(abortSignal));
        runGenAiSpanEnd(options, span, call, { error: error2 });
        throw error2;
      });
    });
  }, "instrumentedRun");
}
__name(instrumentRun, "instrumentRun");
function instrumentWorkersAiClient(client, options) {
  const original = originalClients.get(client) ?? client;
  const instrumented2 = new Proxy(original, { get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (prop === "run" && typeof value === "function") return instrumentRun(value, target, options ?? {});
    return typeof value === "function" ? value.bind(target) : value;
  } });
  originalClients.set(instrumented2, original);
  return instrumented2;
}
__name(instrumentWorkersAiClient, "instrumentWorkersAiClient");

// ../../node_modules/@sentry/server-utils/build/esm/chunks/exports.js
function setAsyncLocalStorageAsyncContextStrategy() {
  const asyncStorage = getAsyncContextStrategy(getMainCarrier()).getTracingChannelBinding?.()?.asyncLocalStorage ?? new AsyncLocalStorage();
  function getScopes() {
    const scopes = asyncStorage.getStore();
    if (scopes) return scopes;
    return {
      scope: getDefaultCurrentScope(),
      isolationScope: getDefaultIsolationScope()
    };
  }
  __name(getScopes, "getScopes");
  function withScope2(callback) {
    const scope = getScopes().scope.clone();
    const isolationScope = getScopes().isolationScope;
    return asyncStorage.run({
      scope,
      isolationScope
    }, () => {
      return callback(scope);
    });
  }
  __name(withScope2, "withScope");
  function withSetScope2(scope, callback) {
    const isolationScope = getScopes().isolationScope;
    return asyncStorage.run({
      scope,
      isolationScope
    }, () => {
      return callback(scope);
    });
  }
  __name(withSetScope2, "withSetScope");
  function withIsolationScope2(callback) {
    const scope = getScopes().scope.clone();
    const isolationScope = getScopes().isolationScope.clone();
    if (!isContinuingTrace(scope.getPropagationContext())) scope.setPropagationContext({
      traceId: generateTraceId(),
      sampleRand: safeMathRandom()
    });
    return asyncStorage.run({
      scope,
      isolationScope
    }, () => {
      return callback(isolationScope);
    });
  }
  __name(withIsolationScope2, "withIsolationScope");
  function withSetIsolationScope(isolationScope, callback) {
    const scope = getScopes().scope.clone();
    return asyncStorage.run({
      scope,
      isolationScope
    }, () => {
      return callback(isolationScope);
    });
  }
  __name(withSetIsolationScope, "withSetIsolationScope");
  setAsyncContextStrategy({
    withScope: withScope2,
    withSetScope: withSetScope2,
    withIsolationScope: withIsolationScope2,
    withSetIsolationScope,
    getCurrentScope: /* @__PURE__ */ __name(() => getScopes().scope, "getCurrentScope"),
    getIsolationScope: /* @__PURE__ */ __name(() => getScopes().isolationScope, "getIsolationScope"),
    getTracingChannelBinding: /* @__PURE__ */ __name(() => {
      return { asyncLocalStorage: asyncStorage };
    }, "getTracingChannelBinding")
  });
  return asyncStorage;
}
__name(setAsyncLocalStorageAsyncContextStrategy, "setAsyncLocalStorageAsyncContextStrategy");
var MAX_SUMMARY_LENGTH = 255;
var IDENTIFIER = "(?:\"[^\"]*\"|'[^']*'|`[^`]*`|[^\\s(,;).'\"`]+)";
var TABLE_NAME = /* @__PURE__ */ (() => `${IDENTIFIER}(?:\\.${IDENTIFIER})*`)();
var DDL_RE = /* @__PURE__ */ (() => new RegExp(`^\\s*(?<operation>(?:CREATE|DROP)\\s+(?:TABLE|INDEX)|ALTER\\s+TABLE)(?:\\s+IF\\s+(?:NOT\\s+)?EXISTS)?\\s+(?<table>${TABLE_NAME})`, "i"))();
var INSERT_RE = /* @__PURE__ */ (() => new RegExp(`^\\s*(?<operation>INSERT|REPLACE)(?:\\s+OR\\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE))?\\s+INTO(?:\\s+TABLE)?\\s+(?<table>${TABLE_NAME})`, "i"))();
var UPDATE_RE = /* @__PURE__ */ (() => new RegExp(`^\\s*(?<operation>UPDATE)(?:\\s+OR\\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE))?\\s+(?<table>${TABLE_NAME})`, "i"))();
var DELETE_RE = /* @__PURE__ */ (() => new RegExp(`^\\s*(?<operation>DELETE)\\s+FROM\\s+(?<table>${TABLE_NAME})`, "i"))();
var SELECT_RE = /^\s*(?:\(\s*)?(?<operation>SELECT)\b/i;
var PRAGMA_RE = /^\s*(?<operation>PRAGMA)\s+(?<command>\S+)/i;
var TOKEN_RE = /\b(?:FROM|JOIN)\s+|\(\s*(SELECT)\b|\b(?:UNION|INTERSECT|EXCEPT|MINUS)\s+(?:ALL\s+)?(SELECT)\b/gi;
var TABLE_REF_RE = /* @__PURE__ */ (() => new RegExp(`^${TABLE_NAME}`))();
var COMMA_TABLE_RE = /* @__PURE__ */ (() => new RegExp(`^\\s*,\\s*(${TABLE_NAME})`))();
var SUBQUERY_SELECT_RE = /^\(\s*(SELECT)\b/i;
function getSqlQuerySummary(query) {
  if (!query) return;
  const pragmaMatch = PRAGMA_RE.exec(query);
  if (pragmaMatch?.groups?.["operation"] && pragmaMatch.groups["command"]) {
    const operation = pragmaMatch.groups["operation"];
    const command = pragmaMatch.groups["command"];
    const parenIdx = command.indexOf("(");
    return truncate2(`${operation} ${parenIdx >= 0 ? command.substring(0, parenIdx) : command}`);
  }
  const ddlMatch = DDL_RE.exec(query);
  if (ddlMatch?.groups?.["operation"] && ddlMatch.groups["table"]) return truncate2(`${ddlMatch.groups["operation"]} ${ddlMatch.groups["table"]}`);
  const insertMatch = INSERT_RE.exec(query);
  if (insertMatch?.groups?.["operation"] && insertMatch.groups["table"]) {
    const parts = [insertMatch.groups["operation"], insertMatch.groups["table"]];
    const rest = query.slice(insertMatch[0].length);
    const subSelect = /\b(SELECT)\b/i.exec(rest);
    if (subSelect?.[1]) {
      parts.push(subSelect[1]);
      const selectTables = extractTableNames(rest.slice(subSelect.index));
      parts.push(...selectTables);
    }
    return truncate2(parts.join(" "));
  }
  const updateMatch = UPDATE_RE.exec(query);
  if (updateMatch?.groups?.["operation"] && updateMatch.groups["table"]) return truncate2(`${updateMatch.groups["operation"]} ${updateMatch.groups["table"]}`);
  const deleteMatch = DELETE_RE.exec(query);
  if (deleteMatch?.groups?.["operation"] && deleteMatch.groups["table"]) return truncate2(`${deleteMatch.groups["operation"]} ${deleteMatch.groups["table"]}`);
  const selectMatch = SELECT_RE.exec(query);
  if (selectMatch?.groups?.["operation"]) {
    const tables = extractTableNames(query.slice(selectMatch[0].length));
    if (tables.length > 0) return truncate2(`${selectMatch.groups["operation"]} ${tables.join(" ")}`);
    return selectMatch.groups["operation"];
  }
  return truncate2(query.trim().split(/\s+/)[0] ?? query);
}
__name(getSqlQuerySummary, "getSqlQuerySummary");
function extractTableNames(sql) {
  const tables = [];
  TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_RE.exec(sql)) !== null) {
    const table2 = match[1] || match[2];
    if (table2) {
      tables.push(table2);
      continue;
    }
    const rest = sql.slice(match.index + match[0].length);
    const subqueryMatch = SUBQUERY_SELECT_RE.exec(rest);
    if (subqueryMatch?.[1]) {
      tables.push(subqueryMatch[1]);
      TOKEN_RE.lastIndex = match.index + match[0].length + subqueryMatch[0].length;
      continue;
    }
    const tableMatch = TABLE_REF_RE.exec(rest);
    if (!tableMatch) continue;
    tables.push(tableMatch[0]);
    let afterTable = rest.slice(tableMatch[0].length);
    let commaMatch;
    while ((commaMatch = COMMA_TABLE_RE.exec(afterTable)) !== null) {
      if (!commaMatch[1]) break;
      tables.push(commaMatch[1]);
      afterTable = afterTable.slice(commaMatch[0].length);
    }
  }
  return tables;
}
__name(extractTableNames, "extractTableNames");
function truncate2(summary) {
  if (summary.length <= MAX_SUMMARY_LENGTH) return summary;
  const truncated = summary.substring(0, MAX_SUMMARY_LENGTH);
  const lastSpace = truncated.lastIndexOf(" ");
  return lastSpace > 0 ? truncated.substring(0, lastSpace) : truncated;
}
__name(truncate2, "truncate");
var integerLiteralRE;
var mssqlIntegerLiteralRE;
function getIntegerLiteralRE(dialect) {
  if (dialect === "mssql") {
    if (!mssqlIntegerLiteralRE) mssqlIntegerLiteralRE = /* @__PURE__ */ new RegExp("(?<!\\?)-?\\b\\d+\\b", "g");
    return mssqlIntegerLiteralRE;
  }
  if (!integerLiteralRE) integerLiteralRE = /* @__PURE__ */ new RegExp("(?<![$?])-?\\b\\d+\\b", "g");
  return integerLiteralRE;
}
__name(getIntegerLiteralRE, "getIntegerLiteralRE");
var NO_RULES = {};
var DOLLAR_QUOTE_RE = /\$(?:[A-Za-z_]\w*)?\$/y;
function findQuotedRunEnd(sql, start, delimiter, backslashEscapes) {
  for (let i = start + 1; i < sql.length; i++) {
    const char = sql[i];
    if (backslashEscapes && char === "\\") i++;
    else if (char === delimiter) {
      if (sql[i + 1] !== delimiter) return i + 1;
      i++;
    }
  }
  return -1;
}
__name(findQuotedRunEnd, "findQuotedRunEnd");
function findBlockCommentEnd(sql, start, nested) {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length && depth > 0) if (sql[i] === "*" && sql[i + 1] === "/") {
    depth--;
    i += 2;
  } else if (nested && sql[i] === "/" && sql[i + 1] === "*") {
    depth++;
    i += 2;
  } else i++;
  return i;
}
__name(findBlockCommentEnd, "findBlockCommentEnd");
function stripLiteralsAndComments(sql, dialect) {
  const [base, rules] = typeof dialect === "string" ? [dialect, NO_RULES] : ["standard", dialect];
  const isMysql = base === "mysql";
  const backslashEscapes = !!rules.backslashEscapes;
  const out = [];
  let i = 0;
  while (i < sql.length) {
    const char = sql.charAt(i);
    const next = sql[i + 1];
    if (char === "-" && next === "-" || (isMysql || rules.hashComments) && char === "#") {
      const lineEnd = sql.indexOf("\n", i);
      i = lineEnd === -1 ? sql.length : lineEnd;
      continue;
    }
    if (char === "/" && next === "*") {
      i = findBlockCommentEnd(sql, i, !!rules.nestedComments);
      continue;
    }
    if (base === "standard" && char === "$" && !isIdentifierChar(sql[i - 1])) {
      const tag2 = matchDollarQuoteTag(sql, i, rules.dollarQuote);
      if (tag2) {
        const bodyEnd = sql.indexOf(tag2, i + tag2.length);
        i = bodyEnd === -1 ? sql.length : bodyEnd + tag2.length;
        out.push("?");
        continue;
      }
    }
    const identifierCloser = getIdentifierCloser(char, base);
    if (identifierCloser) {
      const runEnd = findQuotedRunEnd(sql, i, identifierCloser, backslashEscapes);
      out.push(runEnd === -1 ? "?" : sql.slice(i, runEnd));
      i = runEnd === -1 ? sql.length : runEnd;
      continue;
    }
    if (char === "'" || char === '"' && isMysql) {
      const prefix = char === "'" ? getLiteralPrefix(out, base) : void 0;
      if (prefix) out.pop();
      const runEnd = findQuotedRunEnd(sql, i, char, isMysql || backslashEscapes || prefix === "E");
      i = runEnd === -1 ? sql.length : runEnd;
      out.push("?");
      continue;
    }
    const literalLength = rules.matchLiteral?.(sql, i);
    if (literalLength) {
      out.push("?");
      i += literalLength;
      continue;
    }
    if (rules.isInlineData?.(sql, i, out)) break;
    out.push(char);
    i++;
  }
  return out.join("");
}
__name(stripLiteralsAndComments, "stripLiteralsAndComments");
function getIdentifierCloser(char, dialect) {
  if (char === "`") return "`";
  if (char === '"' && dialect !== "mysql") return '"';
  return char === "[" && dialect === "mssql" ? "]" : void 0;
}
__name(getIdentifierCloser, "getIdentifierCloser");
function isIdentifierChar(char) {
  return char !== void 0 && /[\w$]/.test(char);
}
__name(isIdentifierChar, "isIdentifierChar");
function matchDollarQuoteTag(sql, start, pattern = DOLLAR_QUOTE_RE) {
  pattern.lastIndex = start;
  return pattern.exec(sql)?.[0];
}
__name(matchDollarQuoteTag, "matchDollarQuoteTag");
function getLiteralPrefix(out, dialect) {
  const last = out[out.length - 1];
  if (last?.length !== 1 || isIdentifierChar(out[out.length - 2]?.slice(-1))) return;
  const prefix = last.toUpperCase();
  if (prefix === "X" || prefix === "B" || prefix === "N") return prefix;
  return prefix === "E" && dialect === "standard" ? "E" : void 0;
}
__name(getLiteralPrefix, "getLiteralPrefix");
function sanitizeSqlQuery(sqlQuery, dialect = "standard") {
  if (!sqlQuery) return "Unknown SQL Query";
  return stripLiteralsAndComments(sqlQuery, dialect).replace(/;\s*$/, "").replace(/^[\s;]+/, "").replace(/\s+/g, " ").trim().replace(/\b0x[0-9A-Fa-f]+/gi, "?").replace(/\b(?:TRUE|FALSE)\b/gi, "?").replace(/-?\b\d+\.?\d*[eE][+-]?\d+\b/g, "?").replace(/-?\b\d+\.\d+\b/g, "?").replace(/-?\.\d+\b/g, "?").replace(getIntegerLiteralRE(dialect), "?").replace(/\bIN\b\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi, "IN (?)").replace(/\bIN\b\s*\(\s*\$\d+(?:\s*,\s*\$\d+)*\s*\)/gi, "IN ($?)");
}
__name(sanitizeSqlQuery, "sanitizeSqlQuery");

// ../../node_modules/@sentry/server-utils/build/esm/index.js
import { posix, sep } from "node:path";
import { EventEmitter } from "node:events";
import * as net from "node:net";

// ../../node_modules/@sentry/server-utils/build/esm/index.request-handler.js
function monitorStream(stream, onDone, onError) {
  let reader;
  let finished = false;
  const finish = /* @__PURE__ */ __name((error2) => {
    if (finished) return;
    finished = true;
    try {
      if (error2 && !(isError(error2.error) && error2.error.name === "AbortError")) onError(error2.error);
      onDone();
    } catch (e) {
      DEBUG_BUILD2 && debug.error("Error when a monitored stream finished:", e);
    }
  }, "finish");
  return new ReadableStream({
    start() {
      reader = stream.getReader();
      reader.closed.then(() => finish(), (error2) => finish({ error: error2 }));
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          reader.releaseLock();
        } else controller.enqueue(value);
      } catch (error2) {
        finish({ error: error2 });
        controller.error(error2);
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      finish();
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    }
  }, { highWaterMark: 0 });
}
__name(monitorStream, "monitorStream");
var SERVER_TIMING_HEADER = "server-timing";
var enabledClients = /* @__PURE__ */ new WeakSet();
function withServerTimingTraceHeader(client, response) {
  if (!response || !enabledClients.has(client)) return response;
  try {
    const headers = response.headers;
    const getHeader = /* @__PURE__ */ __name((name) => headers.get(name) ?? void 0, "getHeader");
    if (!getHeader("content-type")?.toLowerCase().startsWith("text/html") || isSharedCacheable(getHeader)) return response;
    const existingValue = getHeader(SERVER_TIMING_HEADER);
    if (existingValue?.includes("sentry-trace")) return response;
    const traceHeader = getTraceServerTimingHeader();
    if (!traceHeader) return response;
    const value = existingValue ? `${existingValue}, ${traceHeader}` : traceHeader;
    try {
      headers.set(SERVER_TIMING_HEADER, value);
      return response;
    } catch {
      const copy = new Response(response.body, response);
      copy.headers.set(SERVER_TIMING_HEADER, value);
      return copy;
    }
  } catch (e) {
    DEBUG_BUILD2 && debug.warn("Failed to add the trace to the Server-Timing header", e);
    return response;
  }
}
__name(withServerTimingTraceHeader, "withServerTimingTraceHeader");
async function wrapServerRequestHandler(config, handler) {
  const { request, client, isolationScope, options, mechanism } = config;
  const method = request.method.toUpperCase();
  const captureError = /* @__PURE__ */ __name((error2) => {
    if (mechanism) captureException(error2, { mechanism });
  }, "captureError");
  const socketAddress = config.getSocketAddress?.();
  isolationScope.setSDKProcessingMetadata({
    normalizedRequest: {
      ...winterCGRequestToRequestData(request),
      data: void 0
    },
    ipAddress: socketAddress?.address
  });
  isolationScope.setContext("response", null);
  if (isServedTunnelRequest(request, client)) {
    let response;
    try {
      response = await handler();
      return response;
    } catch (e) {
      captureError(e);
      throw e;
    } finally {
      config.onDone?.(response);
    }
  }
  const endSession2 = options?.sessions ? startRequestSession(client, {
    requestIsolationScope: isolationScope,
    sessionFlushingDelayMS: options.sessionFlushingDelayMS
  }) : void 0;
  const finish = /* @__PURE__ */ __name((response) => {
    endSession2?.();
    config.onDone?.(response);
  }, "finish");
  const isStreamingResponse = /* @__PURE__ */ __name((response) => {
    const classification = config.isStreamingResponse?.(response);
    return typeof classification === "boolean" ? classification : classifyResponseStreaming(response).isStreaming;
  }, "isStreamingResponse");
  if (method === "OPTIONS" || method === "HEAD") {
    let response;
    try {
      response = await handler();
      return response;
    } catch (e) {
      captureError(e);
      throw e;
    } finally {
      finish(response);
    }
  }
  const dataCollection = client.getDataCollectionOptions();
  const effectiveBodySize = options?.maxRequestBodySize ?? (dataCollection.httpBodies.includes("incomingRequest") ? "medium" : "none");
  const ignoreRequestBody = options?.ignoreRequestBody;
  if (method !== "GET" && effectiveBodySize !== "none" && !(ignoreRequestBody && safeCallback(DEBUG_BUILD2 ? "Error in `ignoreRequestBody`, skipping the body:" : "", () => ignoreRequestBody(request.url, request), () => true))) await captureBodyFromWinterCGRequest(request, isolationScope, effectiveBodySize);
  const urlObject = parseStringToURLObject(request.url);
  const createSpan = shouldCreateSpan(client, options, request, urlObject ? `${urlObject.pathname}${urlObject.search}` : "/");
  return continueTrace({
    sentryTrace: request.headers.get("sentry-trace") || "",
    baggage: request.headers.get("baggage")
  }, async () => {
    config.onTraceContinued?.();
    if (!createSpan) {
      let response;
      try {
        response = withServerTimingTraceHeader(client, await handler());
      } catch (e) {
        captureError(e);
        finish(void 0);
        throw e;
      }
      if (response) isolationScope.setContext("response", { status_code: response.status });
      const inRequestScope = bindToRequestScope(isolationScope);
      return onResponseDone(response, !!response && isStreamingResponse(response), inRequestScope(() => finish(response)), inRequestScope(captureError));
    }
    const [rawName, attributes] = getHttpSpanDetailsFromUrlObject(urlObject, "server", config.origin, request, config.routeName, client);
    const name = attributes[mg] === "route" || !hasSpanStreamingEnabled(client) ? rawName : method || HTTP_SPAN_NAME_FALLBACK;
    const contentLength = request.headers.get("content-length");
    if (contentLength) attributes[sl] = parseInt(contentLength, 10);
    const userAgent = request.headers.get("user-agent");
    if (userAgent) attributes[s_] = userAgent;
    const headers = winterCGHeadersToDict(request.headers);
    if (dataCollection.userInfo) {
      const forwardedAddress = getClientIPAddress(headers);
      if (forwardedAddress) attributes[zi] = forwardedAddress;
      else if (socketAddress) {
        attributes[zi] = socketAddress.address;
        if (socketAddress.port !== void 0) attributes[Wi] = socketAddress.port;
      }
    }
    attributes[zd] = "http";
    Object.assign(attributes, httpHeadersToSpanAttributes(headers, dataCollection));
    Object.assign(attributes, config.attributes);
    attributes[Vb] = NE;
    attributes[Ab] = "server";
    return startSpanManual$1({
      name,
      attributes
    }, async (span) => {
      const { onSpanCreated, onSpanEnd } = options ?? {};
      if (onSpanCreated) safeCallback(DEBUG_BUILD2 ? "Error in `onSpanCreated`:" : "", () => onSpanCreated(span, request), () => void 0);
      let response;
      try {
        response = withServerTimingTraceHeader(client, await handler());
      } catch (e) {
        span.setStatus({
          code: SPAN_STATUS_ERROR,
          message: "internal_error"
        });
        span.end();
        captureError(e);
        finish(void 0);
        throw e;
      }
      if (response) {
        setHttpStatus(span, response.status);
        isolationScope.setContext("response", { status_code: response.status });
        span.setAttributes(httpHeadersToSpanAttributes(responseHeadersToDict(response.headers), dataCollection, "response"));
      }
      const inRequestScope = bindToRequestScope(isolationScope);
      return onResponseDone(response, !!response && isStreamingResponse(response), inRequestScope(() => {
        if (onSpanEnd && response) safeCallback(DEBUG_BUILD2 ? "Error in `onSpanEnd`:" : "", () => onSpanEnd(span, request, response), () => void 0);
        span.end();
        finish(response);
      }), inRequestScope((error2) => {
        span.setStatus({
          code: SPAN_STATUS_ERROR,
          message: "internal_error"
        });
        captureError(error2);
      }));
    });
  });
}
__name(wrapServerRequestHandler, "wrapServerRequestHandler");
function bindToRequestScope(isolationScope) {
  const scope = getCurrentScope();
  return (fn2) => (...args) => withIsolationScope(isolationScope, () => withScope(scope, () => fn2(...args)));
}
__name(bindToRequestScope, "bindToRequestScope");
function shouldCreateSpan(client, options, request, urlPath) {
  if (!(options?.spans ?? hasSpansEnabled(client.getOptions()))) return false;
  if (options?.ignoreStaticAssets && request.method.toUpperCase() === "GET" && isStaticAssetRequest(urlPath)) return false;
  const ignoreIncomingRequests = options?.ignoreIncomingRequests;
  return !(ignoreIncomingRequests && safeCallback(DEBUG_BUILD2 ? "Error in `ignoreIncomingRequests`, creating the span:" : "", () => ignoreIncomingRequests(urlPath, request), () => false));
}
__name(shouldCreateSpan, "shouldCreateSpan");
function onResponseDone(response, isStreaming, onDone, onStreamError) {
  if (isStreaming && response?.body && !response.body.locked) try {
    return new Response(monitorStream(response.body, onDone, onStreamError), response);
  } catch {
  }
  onDone();
  return response;
}
__name(onResponseDone, "onResponseDone");
function responseHeadersToDict(headers) {
  const dict = winterCGHeadersToDict(headers);
  const setCookie = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  if (setCookie.length) dict["set-cookie"] = setCookie;
  return dict;
}
__name(responseHeadersToDict, "responseHeadersToDict");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/asyncContextStrategy.js
function setAsyncLocalStorageAsyncContextStrategyForWorker() {
  if (!getAsyncContextStrategy(getMainCarrier()).withActiveSpan) setAsyncLocalStorageAsyncContextStrategy();
}
__name(setAsyncLocalStorageAsyncContextStrategyForWorker, "setAsyncLocalStorageAsyncContextStrategyForWorker");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/debug-build.js
var DEBUG_BUILD3 = typeof __SENTRY_DEBUG__ === "undefined" || __SENTRY_DEBUG__;

// ../../node_modules/@sentry/cloudflare/build/esm/prod/flush.js
var flushLockRegistries = /* @__PURE__ */ new WeakMap();
function getOriginalWaitUntil(context2) {
  const currentWaitUntil = context2.waitUntil;
  return flushLockRegistries.get(currentWaitUntil)?.originalWaitUntil ?? currentWaitUntil;
}
__name(getOriginalWaitUntil, "getOriginalWaitUntil");
function makeFlushLock(context2) {
  const registry = getOrCreateFlushLockRegistry(context2);
  let resolveAllDone = /* @__PURE__ */ __name(() => void 0, "resolveAllDone");
  const allDone = new Promise((res) => {
    resolveAllDone = res;
  });
  let pending = 0;
  const lock = {
    ready: allDone,
    acquire: /* @__PURE__ */ __name(() => {
      pending++;
    }, "acquire"),
    release: /* @__PURE__ */ __name(() => {
      if (--pending === 0) {
        registry.locks.delete(lock);
        resolveAllDone();
      }
    }, "release"),
    finalize: /* @__PURE__ */ __name(() => {
      if (pending === 0) {
        registry.locks.delete(lock);
        resolveAllDone();
      }
      return allDone;
    }, "finalize")
  };
  registry.locks.add(lock);
  return Object.freeze(lock);
}
__name(makeFlushLock, "makeFlushLock");
function getOrCreateFlushLockRegistry(context2) {
  const waitUntil = context2.waitUntil;
  const existingRegistry = flushLockRegistries.get(waitUntil);
  if (existingRegistry) return existingRegistry;
  const originalWaitUntil = context2.waitUntil.bind(context2);
  const registry = {
    locks: /* @__PURE__ */ new Set(),
    originalWaitUntil
  };
  const instrumentedWaitUntil = /* @__PURE__ */ __name((promise) => {
    const locks = [...registry.locks];
    for (const lock of locks) lock.acquire();
    return originalWaitUntil(promise.finally(() => {
      for (const lock of locks) lock.release();
    }));
  }, "instrumentedWaitUntil");
  flushLockRegistries.set(instrumentedWaitUntil, registry);
  context2.waitUntil = instrumentedWaitUntil;
  return registry;
}
__name(getOrCreateFlushLockRegistry, "getOrCreateFlushLockRegistry");
async function flushAndDispose(client, timeout = 2e3) {
  try {
    if (!client) {
      await flush(timeout);
      return;
    }
    await client.flush(timeout);
  } catch (e) {
    DEBUG_BUILD3 && debug.warn("Failed to flush client", e);
  } finally {
    if (!client?.isCachedClient) try {
      client?.dispose();
    } catch (e) {
      DEBUG_BUILD3 && debug.warn("Failed to dispose client", e);
    }
  }
}
__name(flushAndDispose, "flushAndDispose");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrument.js
var GLOBAL_KEY = "__SENTRY_INSTRUMENTED_MAP__";
function getInstrumentedMap() {
  const globalObj = globalThis;
  if (!globalObj[GLOBAL_KEY]) globalObj[GLOBAL_KEY] = /* @__PURE__ */ new WeakMap();
  return globalObj[GLOBAL_KEY];
}
__name(getInstrumentedMap, "getInstrumentedMap");
function isWeakMapKey(value) {
  return isObjectLike(value) || typeof value === "function";
}
__name(isWeakMapKey, "isWeakMapKey");
function markAsInstrumented(original, instrumented2) {
  try {
    if (isWeakMapKey(original)) getInstrumentedMap().set(original, instrumented2 ?? original);
    if (isWeakMapKey(instrumented2) && instrumented2 !== original) getInstrumentedMap().set(instrumented2, instrumented2);
  } catch {
  }
}
__name(markAsInstrumented, "markAsInstrumented");
function getInstrumented(obj) {
  try {
    if (isWeakMapKey(obj)) return getInstrumentedMap().get(obj);
    return;
  } catch {
    return;
  }
}
__name(getInstrumented, "getInstrumented");
function ensureInstrumented(original, instrumentFn, noMark) {
  const existing = getInstrumented(original);
  if (existing) return existing;
  const instrumented2 = instrumentFn(original);
  if (!noMark) markAsInstrumented(original, instrumented2);
  return instrumented2;
}
__name(ensureInstrumented, "ensureInstrumented");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/options.js
function isVersionMetadata(value) {
  return isObjectLike(value) && "id" in value && typeof value.id === "string";
}
__name(isVersionMetadata, "isVersionMetadata");
function getEnvVar(env, varName) {
  return isObjectLike(env) && varName in env && typeof env[varName] === "string" ? env[varName] : void 0;
}
__name(getEnvVar, "getEnvVar");
function getFinalOptions(options = {}, env) {
  const userOptions = captureOptionsSetByUser(options);
  if (!isObjectLike(env)) return userOptions;
  const release = "SENTRY_RELEASE" in env && typeof env.SENTRY_RELEASE === "string" ? env.SENTRY_RELEASE : GLOBAL_OBJ.SENTRY_RELEASE?.id || ("CF_VERSION_METADATA" in env && isVersionMetadata(env.CF_VERSION_METADATA) ? env.CF_VERSION_METADATA.id : void 0);
  const tracesSampleRate = userOptions.tracesSampleRate ?? parseFloat(getEnvVar(env, "SENTRY_TRACES_SAMPLE_RATE") ?? "");
  return {
    release,
    ...userOptions,
    dsn: userOptions.dsn ?? getEnvVar(env, "SENTRY_DSN"),
    environment: userOptions.environment ?? getEnvVar(env, "SENTRY_ENVIRONMENT"),
    serverName: userOptions.serverName ?? getEnvVar(env, "SENTRY_NAME"),
    tracesSampleRate: isFinite(tracesSampleRate) ? tracesSampleRate : void 0,
    debug: userOptions.debug ?? envToBool(getEnvVar(env, "SENTRY_DEBUG")),
    tunnel: userOptions.tunnel ?? getEnvVar(env, "SENTRY_TUNNEL"),
    traceLifecycle: userOptions.traceLifecycle ?? getTraceLifecycleFromEnv(getEnvVar(env, "SENTRY_TRACE_LIFECYCLE"))
  };
}
__name(getFinalOptions, "getFinalOptions");
function getTraceLifecycleFromEnv(envVar) {
  return envVar === "stream" || envVar === "static" ? envVar : void 0;
}
__name(getTraceLifecycleFromEnv, "getTraceLifecycleFromEnv");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/scope-utils.js
function addCloudResourceContext(scope) {
  scope.setContext("cloud_resource", { [ma]: "cloudflare" });
}
__name(addCloudResourceContext, "addCloudResourceContext");
function addCultureContext(scope, cf) {
  scope.setContext("culture", { timezone: cf.timezone });
}
__name(addCultureContext, "addCultureContext");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/invocationContext.js
var INVOCATION_STATE = /* @__PURE__ */ Symbol("sentryInvocationState");
function getInvocationWaitUntil(state) {
  if (state.waitUntil === void 0) {
    const ctx = state.ctx;
    let resolved = null;
    try {
      const original = ctx && getOriginalWaitUntil(ctx);
      resolved = original ? original.bind(ctx) : null;
    } catch {
    }
    state.waitUntil = resolved;
  }
  return state.waitUntil ?? void 0;
}
__name(getInvocationWaitUntil, "getInvocationWaitUntil");
function setInvocationState(scope, state) {
  if (scope === getDefaultIsolationScope()) {
    DEBUG_BUILD3 && debug.warn("[Sentry] Cannot track this invocation. Telemetry captured after the invocation ends may not be delivered.");
    return;
  }
  scope.refs[INVOCATION_STATE] = state;
}
__name(setInvocationState, "setInvocationState");
function getInvocationState() {
  const isolationScope = getIsolationScope();
  if (isolationScope === getDefaultIsolationScope()) return;
  return isolationScope.refs[INVOCATION_STATE];
}
__name(getInvocationState, "getInvocationState");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/client.js
var SPAN_STREAMING_INTEGRATION_NAME = "SpanStreaming";
var CloudflareClient = class extends ServerRuntimeClient {
  static {
    __name(this, "CloudflareClient");
  }
  /**
  * Creates a new Cloudflare SDK instance.
  * @param options Configuration options for this SDK.
  */
  constructor(options) {
    applySdkMetadata(options, "cloudflare");
    options._metadata = options._metadata || {};
    const { flushLock, ...serverOptions } = options;
    const workerInfo = GLOBAL_OBJ.__SENTRY_CLOUDFLARE_WORKER__;
    const clientOptions = {
      ...serverOptions,
      platform: "javascript",
      runtime: {
        name: "cloudflare",
        version: workerInfo?.compatibilityDate
      },
      serverName: serverOptions.serverName ?? workerInfo?.name,
      _flushInterval: 0
    };
    if ((typeof __SENTRY_TRACING__ === "undefined" || __SENTRY_TRACING__) && clientOptions.traceLifecycle !== "static" && !clientOptions.integrations.some((i) => i.name === SPAN_STREAMING_INTEGRATION_NAME)) clientOptions.integrations.push(spanStreamingIntegration({ flushOnSegmentEnd: false }));
    super(clientOptions);
    this._pendingSpans = /* @__PURE__ */ new Set();
    this._spanCompletionPromise = null;
    this._resolveSpanCompletion = null;
    this._unsubscribeSpanStart = null;
    this._unsubscribeSpanEnd = null;
    this._inBoundaryFlush = false;
    this._envelopeDuringBoundaryFlush = false;
    this._pendingEagerDrains = /* @__PURE__ */ new Set();
    this._flushLock = flushLock;
    this.isCachedClient = options.cacheClient === true;
    if (!this.isCachedClient) {
      this._unsubscribeSpanStart = this.on("spanStart", (span) => {
        const spanId = span.spanContext().spanId;
        DEBUG_BUILD3 && debug.log("[CloudflareClient] Span started:", spanId);
        if (!spanIsSampled(span)) return;
        this._pendingSpans.add(spanId);
        if (!this._spanCompletionPromise) this._spanCompletionPromise = new Promise((resolve) => {
          this._resolveSpanCompletion = resolve;
        });
      });
      this._unsubscribeSpanEnd = this.on("spanEnd", (span) => {
        const spanId = span.spanContext().spanId;
        DEBUG_BUILD3 && debug.log("[CloudflareClient] Span ended:", spanId);
        this._pendingSpans.delete(spanId);
        if (this._pendingSpans.size === 0 && this._resolveSpanCompletion) {
          DEBUG_BUILD3 && debug.log("[CloudflareClient] All spans completed, preparing to flush");
          this._resolveSpanCompletion();
          this._resetSpanCompletionPromise();
        }
      });
    }
  }
  /**
  * Flushes pending operations and ensures all data is processed.
  *
  * Each phase waits at most `timeout`: the flush lock of a per-invocation client, pending spans, event
  * processing and the transport drain. So a flush can take a small multiple of `timeout`, which stays well
  * below Cloudflare's 30 second `waitUntil` limit for the timeouts the SDK uses. Sends still pending when
  * the drain times out are aborted.
  *
  * @param {number} [timeout] - Maximum time in milliseconds for each phase of the flush.
  * @return {Promise<boolean>} A promise that resolves to a boolean indicating whether the flush operation was successful.
  */
  async flush(timeout) {
    if (this._flushLock) {
      let timer;
      await Promise.race([this._flushLock.finalize(), ...timeout ? [new Promise((resolve) => timer = setTimeout(resolve, timeout))] : []]);
      clearTimeout(timer);
    }
    if (this._pendingSpans.size > 0 && this._spanCompletionPromise) {
      DEBUG_BUILD3 && debug.log("[CloudflareClient] Waiting for", this._pendingSpans.size, "pending spans to complete...");
      const timeoutMs = timeout ?? 5e3;
      await Promise.race([this._spanCompletionPromise, new Promise((resolve) => setTimeout(() => {
        DEBUG_BUILD3 && debug.log("[CloudflareClient] Span completion timeout after", timeoutMs, "ms, flushing anyway");
        resolve(void 0);
      }, timeoutMs))]);
    }
    this._inBoundaryFlush = true;
    let flushed;
    try {
      flushed = await super.flush(timeout);
    } finally {
      this._inBoundaryFlush = false;
    }
    if (this._envelopeDuringBoundaryFlush) {
      this._envelopeDuringBoundaryFlush = false;
      const transport = this.getTransport();
      if (transport) this._registerWithInvocationWaitUntil(transport.flush(timeout ?? 2e3));
    }
    await Promise.all(this._pendingEagerDrains);
    return flushed;
  }
  /**
  * Sends the check-in at once instead of holding it for the flush at the end of the invocation.
  * An `in_progress` check-in of a run that is longer than the check-in margin would otherwise
  * reach Sentry too late, and Sentry would mark the run as missed.
  */
  captureCheckIn(checkIn, monitorConfig, scope) {
    const checkInId = super.captureCheckIn(checkIn, monitorConfig, scope);
    const transport = this.getTransport();
    if (transport) this._registerWithInvocationWaitUntil(transport.flush(2e3));
    return checkInId;
  }
  /**
  * Disposes of the client and releases all resources.
  *
  * This method clears all Cloudflare-specific state in addition to the base client cleanup.
  * It unsubscribes from span lifecycle events and clears pending span tracking.
  *
  * Call this method after flushing to allow the client to be garbage collected.
  * After calling dispose(), the client should not be used anymore.
  */
  dispose() {
    DEBUG_BUILD3 && debug.log("[CloudflareClient] Disposing client...");
    super.dispose();
    if (this._unsubscribeSpanStart) {
      this._unsubscribeSpanStart();
      this._unsubscribeSpanStart = null;
    }
    if (this._unsubscribeSpanEnd) {
      this._unsubscribeSpanEnd();
      this._unsubscribeSpanEnd = null;
    }
    this._resetSpanCompletionPromise();
    this._flushLock = void 0;
  }
  /** @inheritDoc */
  _setupIntegrations() {
    _INTERNAL_clearAiProviderSkips();
    super._setupIntegrations();
    if (this.isCachedClient) {
      this.on("flush", () => {
        const invocationState = getInvocationState();
        if (invocationState) invocationState.flushPointReached = true;
      });
      this._setupEagerEnvelopeDelivery();
      this._setupEagerBufferDelivery();
    }
  }
  /**
  * Resets the span completion promise and resolve function.
  */
  _resetSpanCompletionPromise() {
    this._pendingSpans.clear();
    this._spanCompletionPromise = null;
    this._resolveSpanCompletion = null;
  }
  /**
  * Drains the transport after an envelope has been accepted past the invocation's
  * flush point. The transport queues request producers until `flush()`; before the
  * flush point the boundary `flush()` drains everything, but envelopes created after
  * it (post-response `waitUntil` work, detached continuations) have no later flush to
  * ride. The drain is registered with the invocation's `waitUntil` to keep the fetch
  * alive; outside any instrumented invocation it always runs.
  */
  _setupEagerEnvelopeDelivery() {
    this.on("afterEnvelope", () => {
      const transport = this.getTransport();
      const invocationState = getInvocationState();
      if (!transport || invocationState && !invocationState.flushPointReached) return;
      if (this._inBoundaryFlush) {
        this._envelopeDuringBoundaryFlush = true;
        return;
      }
      this._registerWithInvocationWaitUntil(transport.flush(2e3));
    });
  }
  /**
  * Turns spans, logs and metrics captured past the invocation's flush point into
  * envelopes. Before the flush point the boundary `flush()` drains their buffers; after
  * it (or outside any instrumented invocation) nothing else would: the log/metric idle
  * timer is disabled for this runtime (`_flushInterval: 0`) and the span buffer's own 5s
  * timer fires outside any invocation, where the runtime suspends the send. Each capture
  * drains only its own bucket (the ended span's trace, the log buffer, the metric
  * buffer), so a fan-out of concurrent traces stays one envelope per trace. RPC method
  * spans never reach this path: `wrapMethodWithSentry` runs the boundary flush after the
  * method span has ended, so only work past that (e.g. detached continuations) lands here.
  */
  _setupEagerBufferDelivery() {
    this.on("afterSpanEnd", (span) => {
      const traceId = span.spanContext().traceId;
      this._eagerDrain(() => this.emit("flushTraceSpans", traceId));
    });
    this.on("afterCaptureLog", () => this._eagerDrain(() => flushLogsBuffer(this)));
    this.on("afterCaptureMetric", () => this._eagerDrain(() => flushMetricsBuffer(this)));
  }
  /**
  * Runs `drain` unless the owning invocation has not reached its flush point yet
  * (before it the boundary `flush()` delivers the buffers).
  */
  _eagerDrain(drain) {
    const invocationState = getInvocationState();
    if (invocationState && !invocationState.flushPointReached) return;
    drain();
  }
  /**
  * Attaches a promise to the `waitUntil` of the invocation that owns the current
  * async context, so the runtime keeps the send alive after the response is returned.
  * Outside any instrumented invocation (or where the context has no `waitUntil`,
  * e.g. Astro prerendering) only the next `flush()` waits for the send.
  */
  _registerWithInvocationWaitUntil(promise) {
    const pending = Promise.resolve(promise).then(() => void 0, () => void 0);
    this._pendingEagerDrains.add(pending);
    pending.then(() => this._pendingEagerDrains.delete(pending));
    const invocationState = getInvocationState();
    const waitUntil = invocationState && getInvocationWaitUntil(invocationState);
    if (!waitUntil) return;
    try {
      waitUntil(pending);
    } catch {
    }
  }
};

// ../../node_modules/@sentry/cloudflare/build/esm/prod/clientCache.js
var GLOBAL_CLIENT_KEY = "__SENTRY_CLOUDFLARE_CLIENT__";
function getCachedClient() {
  return GLOBAL_OBJ[GLOBAL_CLIENT_KEY];
}
__name(getCachedClient, "getCachedClient");
function cacheClient(client) {
  GLOBAL_OBJ[GLOBAL_CLIENT_KEY] = client;
}
__name(cacheClient, "cacheClient");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/integrations/fetch.js
var fetchIntegration = createFetchIntegration({
  name: "Fetch",
  spanOrigin: "auto.http.fetch"
});

// ../../node_modules/@sentry/cloudflare/build/esm/prod/integrations/httpServer.js
var INTEGRATION_NAME2 = "HttpServer";
function getHttpServerRequestOptions(client) {
  return client.getIntegrationByName(INTEGRATION_NAME2)?.requestOptions ?? { maxRequestBodySize: "none" };
}
__name(getHttpServerRequestOptions, "getHttpServerRequestOptions");
var _httpServerIntegration = /* @__PURE__ */ __name(((options = {}) => {
  return {
    name: INTEGRATION_NAME2,
    requestOptions: {
      maxRequestBodySize: options.maxRequestBodySize,
      ignoreRequestBody: options.ignoreRequestBody,
      ignoreIncomingRequests: options.ignoreIncomingRequests,
      ignoreStaticAssets: options.ignoreStaticAssets ?? true,
      spans: options.spans,
      onSpanCreated: options.onSpanCreated,
      onSpanEnd: options.onSpanEnd
    }
  };
}), "_httpServerIntegration");
var httpServerIntegration = defineIntegration(_httpServerIntegration);

// ../../node_modules/@sentry/cloudflare/build/esm/prod/transport.js
var DEFAULT_TRANSPORT_BUFFER_SIZE = 256;
var IsolatedPromiseBuffer = class {
  static {
    __name(this, "IsolatedPromiseBuffer");
  }
  constructor(_bufferSize = DEFAULT_TRANSPORT_BUFFER_SIZE) {
    this.$ = [];
    this._taskProducers = [];
    this._bufferSize = _bufferSize;
  }
  /**
  * @inheritdoc
  */
  add(taskProducer) {
    if (this._taskProducers.length >= this._bufferSize) return Promise.reject(SENTRY_BUFFER_FULL_ERROR);
    this._taskProducers.push(taskProducer);
    return Promise.resolve({});
  }
  /**
  * @inheritdoc
  */
  drain(timeout) {
    const oldTaskProducers = [...this._taskProducers];
    this._taskProducers = [];
    const drainController = new AbortController();
    this.drainSignal = drainController.signal;
    const tasks = oldTaskProducers.map((taskProducer) => {
      try {
        return taskProducer();
      } catch (error2) {
        return Promise.reject(error2);
      }
    });
    this.drainSignal = void 0;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (timeout && timeout > 0) {
          drainController.abort();
          resolve(false);
        }
      }, timeout);
      Promise.all(tasks.map((task) => task.then(null, () => {
      }))).then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
};
function makeCloudflareTransport(options) {
  const buffer = new IsolatedPromiseBuffer(options.bufferSize);
  function makeRequest(request) {
    const drainSignal = buffer.drainSignal;
    const callerSignal = options.fetchOptions?.signal ?? void 0;
    const signal = drainSignal && callerSignal ? AbortSignal.any([drainSignal, callerSignal]) : drainSignal ?? callerSignal;
    const requestOptions = {
      body: request.body,
      method: "POST",
      headers: options.headers,
      ...options.fetchOptions,
      ...signal ? { signal } : {}
    };
    return suppressTracing(() => {
      return (options.fetch ?? fetch)(options.url, requestOptions).then(async (response) => {
        try {
          await response.text();
        } catch {
        }
        return {
          statusCode: response.status,
          headers: {
            "x-sentry-rate-limits": response.headers.get("X-Sentry-Rate-Limits"),
            "retry-after": response.headers.get("Retry-After")
          }
        };
      });
    });
  }
  __name(makeRequest, "makeRequest");
  return createTransport(options, makeRequest, buffer);
}
__name(makeCloudflareTransport, "makeCloudflareTransport");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/vendor/stacktrace.js
function workersStackLineParser(getModule2) {
  const [arg1, arg2] = nodeStackLineParser(getModule2);
  const fn2 = /* @__PURE__ */ __name((line) => {
    const result = arg2(line);
    if (result) {
      const filename = result.filename;
      result.abs_path = filename !== void 0 && !filename.startsWith("/") ? `/${filename}` : filename;
      result.in_app = filename !== void 0;
    }
    return result;
  }, "fn");
  return [arg1, fn2];
}
__name(workersStackLineParser, "workersStackLineParser");
function getModule(filename) {
  if (!filename) return;
  return basename(filename, ".js");
}
__name(getModule, "getModule");
var defaultStackParser = createStackParser(workersStackLineParser(getModule));

// ../../node_modules/@sentry/cloudflare/build/esm/prod/baseSdk.js
function getRegisteredChannelIntegrations() {
  const registered = GLOBAL_OBJ.__SENTRY_ORCHESTRION__?.integrations;
  return registered ? [...registered.values()].map((factory) => factory()) : [];
}
__name(getRegisteredChannelIntegrations, "getRegisteredChannelIntegrations");
function getDefaultIntegrations(options) {
  return [
    ...options.enableDedupe === false ? [] : [dedupeIntegration()],
    eventFiltersIntegration(),
    functionToStringIntegration(),
    conversationIdIntegration(),
    linkedErrorsIntegration(),
    fetchIntegration(),
    httpServerIntegration(),
    requestDataIntegration(),
    consoleIntegration(),
    ...getRegisteredChannelIntegrations()
  ];
}
__name(getDefaultIntegrations, "getDefaultIntegrations");
function initBaseSdk(options) {
  const cached = getCachedClient();
  const cacheEnabled = options.cacheClient !== false;
  if (cacheEnabled && cached && !isClientClosed(cached)) {
    if (DEBUG_BUILD3 && cached.getOptions().dsn !== options.dsn) debug.warn("[Sentry] init() was called with a different DSN than the cached client of this isolate; the cached client keeps its DSN. Pass `cacheClient: false` for per-invocation options.");
    getCurrentScope().update(options.initialScope);
    setCurrentClient(cached);
    return cached;
  }
  const usesSdkDefaults = options.defaultIntegrations === void 0 || !!options._extendsDefaultIntegrations;
  if (options.defaultIntegrations === void 0) options.defaultIntegrations = getDefaultIntegrations(options);
  const invocationContext = options.ctx;
  const flushLock = !cacheEnabled && invocationContext ? makeFlushLock(invocationContext) : void 0;
  delete options.ctx;
  const clientOptions = {
    ...options,
    cacheClient: cacheEnabled,
    stackParser: stackParserFromStackParserOptions(options.stackParser || defaultStackParser),
    integrations: getIntegrationsToSetup(options),
    transport: options.transport || makeCloudflareTransport,
    flushLock
  };
  if (!cacheEnabled) getCurrentScope().setClient(void 0);
  const client = initAndBind(CloudflareClient, clientOptions);
  if (cacheEnabled && client) cacheClient(client);
  const userIntegrations = options.integrations;
  client.on("orchestrion.module-injected", (moduleName) => {
    const factory = GLOBAL_OBJ.__SENTRY_ORCHESTRION__?.integrations?.get(moduleName);
    if (!usesSdkDefaults || !factory) return;
    const integration = factory();
    if (typeof userIntegrations !== "function") {
      client.addIntegration(integration);
      return;
    }
    const kept = safeCallback(DEBUG_BUILD3 ? "Error in the `integrations` function, skipping a late-loaded integration:" : "", () => getIntegrationsToSetup({
      defaultIntegrations: [integration],
      integrations: userIntegrations
    }).find(({ name }) => name === integration.name), () => void 0);
    if (kept) client.addIntegration(kept);
  });
  return client;
}
__name(initBaseSdk, "initBaseSdk");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/opentelemetry/tracer.js
var import_api2 = __toESM(require_src(), 1);

// ../../node_modules/@sentry/opentelemetry/build/esm/index.js
var import_api = __toESM(require_src(), 1);
import { AsyncLocalStorage as AsyncLocalStorage2 } from "node:async_hooks";
var SENTRY_FORK_SET_ISOLATION_SCOPE_CONTEXT_KEY = /* @__PURE__ */ (0, import_api.createContextKey)("sentry_fork_set_isolation_scope");
var SUPPRESS_TRACING_KEY2 = /* @__PURE__ */ (0, import_api.createContextKey)("OpenTelemetry SDK Context Key SUPPRESS_TRACING");
function isTracingSuppressed2(context2) {
  return context2.getValue(SUPPRESS_TRACING_KEY2) === true;
}
__name(isTracingSuppressed2, "isTracingSuppressed");
function convertSpanLinkType(links) {
  return links;
}
__name(convertSpanLinkType, "convertSpanLinkType");
var SentryTracer = class {
  static {
    __name(this, "SentryTracer");
  }
  /** @inheritdoc */
  startSpan(name, options = {}, ctx) {
    const parentContext = ctx || import_api.context.active();
    const parentSpanCandidate = options.root ? void 0 : import_api.trace.getSpan(parentContext);
    const parentSpan = parentSpanCandidate && (0, import_api.isSpanContextValid)(parentSpanCandidate.spanContext()) ? parentSpanCandidate : void 0;
    if (isTracingSuppressed2(parentContext)) return this._createNonRecordingSpan(parentSpan);
    const span = this._startSentrySpan(name, options, parentSpan, ctx !== void 0);
    markSpanAsTracerProviderSpan(span);
    return span;
  }
  startActiveSpan(name, optionsOrFn, contextOrFn, fn2) {
    const options = typeof optionsOrFn === "function" ? {} : optionsOrFn;
    const explicitCtx = typeof contextOrFn === "function" || contextOrFn === void 0 ? void 0 : contextOrFn;
    const ctx = explicitCtx ?? import_api.context.active();
    const callback = typeof optionsOrFn === "function" ? optionsOrFn : typeof contextOrFn === "function" ? contextOrFn : fn2;
    const span = this.startSpan(name, options, explicitCtx);
    const capturedIsolationScope = getCapturedScopesOnSpan(span).isolationScope;
    const withCapturedIsolationScope = /* @__PURE__ */ __name((contextToFork) => capturedIsolationScope ? contextToFork.setValue(SENTRY_FORK_SET_ISOLATION_SCOPE_CONTEXT_KEY, capturedIsolationScope) : contextToFork, "withCapturedIsolationScope");
    if (spanIsIgnored(span) && this._hasParentSpan(options, explicitCtx)) return import_api.context.with(withCapturedIsolationScope(ctx), () => callback(span));
    return import_api.context.with(withCapturedIsolationScope(import_api.trace.setSpan(ctx, span)), () => {
      if (import_api.trace.getSpan(import_api.context.active()) !== span) return withScope((scope) => {
        _setSpanForScope(scope, span);
        return callback(span);
      });
      _setSpanForScope(getCurrentScope(), span);
      return callback(span);
    });
  }
  /**
  * Whether a span started with these arguments gets a parent. Mirrors the parent lookup in `startSpan`
  * plus core's fallback to the scope's active span, which is what parents the span on runtimes without an
  * OTel context manager.
  */
  _hasParentSpan(options, explicitCtx) {
    if (options.root) return false;
    const parentSpan = explicitCtx ? import_api.trace.getSpan(explicitCtx) : getActiveSpan();
    return !!parentSpan && (0, import_api.isSpanContextValid)(parentSpan.spanContext());
  }
  _startSentrySpan(name, options, parentSpan, hasExplicitContext) {
    const sentryOptions2 = {
      name,
      attributes: options.attributes || {},
      links: convertSpanLinkType(options.links),
      startTime: options.startTime != null ? otelTimeInputToSeconds(options.startTime) : void 0
    };
    if (options.kind) sentryOptions2.attributes[Ab] = spanKindToName(options.kind);
    if (options.root) return startNewTrace(() => startInactiveSpan$1({
      ...sentryOptions2,
      parentSpan: null
    }));
    if (parentSpan) return startInactiveSpan$1({
      ...sentryOptions2,
      parentSpan
    });
    return startInactiveSpan$1({
      ...sentryOptions2,
      parentSpan: hasExplicitContext ? null : void 0
    });
  }
  _createNonRecordingSpan(parentSpan) {
    const traceId = parentSpan?.spanContext().traceId ?? getCurrentScope().getPropagationContext().traceId;
    const span = new SentryNonRecordingSpan({ traceId });
    if (parentSpan) addChildSpanToSpan(parentSpan, span);
    setCapturedScopesOnSpan(span, getCurrentScope(), getIsolationScope());
    return span;
  }
};
var SentryTracerProvider = class {
  static {
    __name(this, "SentryTracerProvider");
  }
  constructor() {
    this._tracers = /* @__PURE__ */ new Map();
  }
  /** @inheritdoc */
  getTracer(name, version, options) {
    const key = JSON.stringify([
      name,
      version,
      options
    ]);
    const cachedTracer = this._tracers.get(key);
    if (cachedTracer) return cachedTracer;
    const tracer = new SentryTracer();
    this._tracers.set(key, tracer);
    return tracer;
  }
  /** Compatibility with SDK tracer providers. */
  forceFlush() {
    return Promise.resolve();
  }
  /** Compatibility with SDK tracer providers. */
  shutdown() {
    return Promise.resolve();
  }
};

// ../../node_modules/@sentry/cloudflare/build/esm/prod/opentelemetry/tracer.js
function setupOpenTelemetryTracer() {
  import_api2.trace.setGlobalTracerProvider(new SentryTracerProvider());
}
__name(setupOpenTelemetryTracer, "setupOpenTelemetryTracer");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/orchestrion-deferred-queue.js
function getDeferredEvents() {
  var _ref;
  const marker = (_ref = globalThis).__SENTRY_ORCHESTRION__ ?? (_ref.__SENTRY_ORCHESTRION__ = {});
  return marker.deferredChannelEvents ?? (marker.deferredChannelEvents = []);
}
__name(getDeferredEvents, "getDeferredEvents");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/orchestrion-deferred-channels.js
function flushDeferredChannelEvents() {
  const deferred = getDeferredEvents();
  if (deferred.length === 0) return;
  const pending = deferred.splice(0, deferred.length);
  for (const { channel, ctx, hadError } of pending) try {
    channel.start.publish(ctx);
    if (hadError) channel.error.publish(ctx);
    channel.end.publish(ctx);
  } catch (error2) {
    DEBUG_BUILD3 && debug.warn("[orchestrion] failed to emit a deferred channel event", error2);
  }
}
__name(flushDeferredChannelEvents, "flushDeferredChannelEvents");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/cloudflareTrace.js
var TRACE_ID_REGEXP = /^(?!0{32})[0-9a-f]{32}$/;
var SPAN_ID_REGEXP = /^(?!0{16})[0-9a-f]{16}$/;
function continueCloudflareTrace(context2) {
  if (hasSpansEnabled() || isContinuingTrace(getCurrentScope().getPropagationContext())) return;
  let spanContext;
  try {
    const span = context2?.tracing?.getActiveSpan?.();
    spanContext = span?.isTraced ? span.spanContext?.() : void 0;
  } catch {
    return;
  }
  if (!spanContext || !TRACE_ID_REGEXP.test(spanContext.traceId) || !SPAN_ID_REGEXP.test(spanContext.spanId)) return;
  getCurrentScope().setPropagationContext({
    traceId: spanContext.traceId,
    parentSpanId: spanContext.spanId,
    sampleRand: safeMathRandom()
  });
}
__name(continueCloudflareTrace, "continueCloudflareTrace");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/invocationScope.js
var constructionScopes = /* @__PURE__ */ new WeakSet();
function withConstructionIsolationScope(callback) {
  if (getIsolationScope() !== getDefaultIsolationScope()) return callback();
  return withIsolationScope((scope) => {
    constructionScopes.add(scope);
    return callback();
  });
}
__name(withConstructionIsolationScope, "withConstructionIsolationScope");
function withInvocationIsolationScope(callback, context2) {
  const isolationScope = getIsolationScope();
  const isEntryPoint = isolationScope === getDefaultIsolationScope() || constructionScopes.has(isolationScope);
  const newIsolationScope = isEntryPoint ? isolationScope.clone() : isolationScope;
  if (isEntryPoint) setInvocationState(newIsolationScope, { ctx: context2 });
  return withIsolationScope(newIsolationScope, () => callback(newIsolationScope));
}
__name(withInvocationIsolationScope, "withInvocationIsolationScope");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/wrapRequestHandlerWithInit.js
function isDurableObjectContext(context2) {
  return !!context2 && "storage" in context2;
}
__name(isDurableObjectContext, "isDurableObjectContext");
function getRequestErrorMechanismType(context2) {
  return isDurableObjectContext(context2) ? "auto.faas.cloudflare.durable_object" : "auto.http.cloudflare";
}
__name(getRequestErrorMechanismType, "getRequestErrorMechanismType");
function stripVinextInternalData(request) {
  if (!request.url.includes("__vinext_cache_key=")) return request;
  try {
    const url = new URL(request.url);
    url.searchParams.delete("__vinext_cache_key");
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) if (name.startsWith("x-vinext-internal-")) headers.delete(name);
    return new Request(url.toString(), {
      method: request.method,
      headers,
      cf: request.cf
    });
  } catch {
    return request;
  }
}
__name(stripVinextInternalData, "stripVinextInternalData");
function wrapRequestHandlerWithInit(wrapperOptions, handler, initSdk) {
  return withInvocationIsolationScope(async (isolationScope) => {
    const { options, request, captureErrors = true } = wrapperOptions;
    const context2 = wrapperOptions.context;
    const invocationState = getInvocationState();
    const waitUntil = invocationState ? getInvocationWaitUntil(invocationState) : context2 ? getOriginalWaitUntil(context2).bind(context2) : void 0;
    const client = initSdk({
      ...options,
      ctx: context2
    });
    isolationScope.setClient(client);
    if (waitUntil) setScopeFlushedByRuntime(isolationScope);
    flushDeferredChannelEvents();
    const tunnelResponse = !isDurableObjectContext(context2) && handleServedTunnelRequest(request, client);
    if (tunnelResponse) return tunnelResponse.finally(() => waitUntil?.(flushAndDispose(client)));
    addCloudResourceContext(isolationScope);
    const attributes = {};
    if (request.cf) {
      addCultureContext(isolationScope, request.cf);
      if (typeof request.cf.httpProtocol === "string") {
        const [protocolName, protocolVersion] = request.cf.httpProtocol.toLowerCase().split("/");
        attributes[zd] = protocolName;
        attributes[Kd] = protocolVersion;
      }
    }
    if (!client) try {
      return await handler();
    } finally {
      waitUntil?.(flushAndDispose(client));
    }
    return wrapServerRequestHandler({
      request: stripVinextInternalData(request),
      client,
      isolationScope: getIsolationScope(),
      options: getHttpServerRequestOptions(client),
      origin: "auto.http.cloudflare",
      mechanism: captureErrors ? {
        handled: false,
        type: getRequestErrorMechanismType(context2)
      } : void 0,
      attributes,
      onTraceContinued: /* @__PURE__ */ __name(() => continueCloudflareTrace(context2), "onTraceContinued"),
      isStreamingResponse: /* @__PURE__ */ __name((response) => {
        const classification = safeCallback(DEBUG_BUILD3 ? "Error in `isStreamingResponse`, using the default classification:" : "", () => options.isStreamingResponse?.(response, request), () => void 0);
        return typeof classification === "boolean" ? classification : void 0;
      }, "isStreamingResponse"),
      onDone: /* @__PURE__ */ __name((response) => {
        if (response?.status === 101) waitUntil?.(client.flush(2e3));
        else waitUntil?.(flushAndDispose(client));
      }, "onDone")
    }, () => handler());
  }, wrapperOptions.context);
}
__name(wrapRequestHandlerWithInit, "wrapRequestHandlerWithInit");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/sdk.js
function init(userOptions) {
  const options = captureOptionsSetByUser(userOptions);
  options.enableOpenTelemetrySetup ?? (options.enableOpenTelemetrySetup = false);
  if (options.enableOpenTelemetrySetup) setupOpenTelemetryTracer();
  return initBaseSdk(options);
}
__name(init, "init");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/internalStorageKey.js
function targetsCloudflareInternalKey(key, allowlist) {
  if (!key) return false;
  if (!(key.startsWith("cf_") || key.startsWith("cf:") || key.startsWith("__ps_") || key.startsWith("/"))) return false;
  return !allowlist?.length || !stringMatchesSomePattern(key, allowlist, true);
}
__name(targetsCloudflareInternalKey, "targetsCloudflareInternalKey");
function getStorageKeys(methodName, args) {
  const [first] = args;
  if (methodName === "get" || methodName === "delete") {
    if (typeof first === "string") return [first];
    if (Array.isArray(first)) return first.filter((k) => typeof k === "string");
    return;
  }
  if (methodName === "put") {
    if (typeof first === "string") return [first];
    if (first && typeof first === "object" && !Array.isArray(first)) return Object.keys(first);
    return;
  }
  if (methodName === "list") {
    const prefix = first && typeof first === "object" ? first.prefix : void 0;
    return typeof prefix === "string" ? [prefix] : void 0;
  }
}
__name(getStorageKeys, "getStorageKeys");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/agents/types.js
var AGENT_CONVERSATION_ID_STORAGE_KEY = "__SENTRY_AGENT_CONVERSATION_ID__";

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/traceLinks.js
var import_api3 = __toESM(require_src(), 1);
var SENTRY_TRACE_LINK_KEY_PREFIX = "__SENTRY_TRACE_LINK__";
function getTraceLinkKey(methodName) {
  return `${SENTRY_TRACE_LINK_KEY_PREFIX}${methodName}`;
}
__name(getTraceLinkKey, "getTraceLinkKey");
function storeSpanContext(originalStorage, methodName) {
  try {
    const activeSpan = getActiveSpan();
    if (activeSpan) {
      const spanContext = activeSpan.spanContext();
      const storedContext = {
        traceId: spanContext.traceId,
        spanId: spanContext.spanId,
        sampled: spanIsSampled(activeSpan)
      };
      originalStorage.kv.put(getTraceLinkKey(methodName), storedContext);
    }
  } catch (error2) {
    DEBUG_BUILD3 && debug.log(`[CloudflareClient] Error storing span context for method ${methodName}`, error2);
  }
}
__name(storeSpanContext, "storeSpanContext");
function getStoredSpanContext(originalStorage, methodName) {
  try {
    return originalStorage.kv.get(getTraceLinkKey(methodName));
  } catch (error2) {
    DEBUG_BUILD3 && debug.log(`[CloudflareClient] Error retrieving span context for method ${methodName}`, error2);
    return;
  }
}
__name(getStoredSpanContext, "getStoredSpanContext");
function buildSpanLinks(storedContext) {
  return [{
    context: {
      traceId: storedContext.traceId,
      spanId: storedContext.spanId,
      traceFlags: storedContext.sampled ? import_api3.TraceFlags.SAMPLED : import_api3.TraceFlags.NONE
    },
    attributes: { [wb]: "previous_trace" }
  }];
}
__name(buildSpanLinks, "buildSpanLinks");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/sentryStorageKeys.js
var SENTRY_STORAGE_KEYS = [getTraceLinkKey("alarm"), AGENT_CONVERSATION_ID_STORAGE_KEY];
var MAX_LIST_LIMIT = 2 ** 31 - 1;
var ITERATOR_PROTOTYPE = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
function hideSentryKeysFromList(list) {
  return async function(options) {
    const entries = await Reflect.apply(list, this, [widenLimit(options)]);
    for (const key of SENTRY_STORAGE_KEYS) entries.delete(key);
    const limit = getLimit(options);
    if (entries.size > limit) for (const key of [...entries.keys()].slice(limit)) entries.delete(key);
    return entries;
  };
}
__name(hideSentryKeysFromList, "hideSentryKeysFromList");
function hideSentryKeysFromSyncList(list) {
  return function(options) {
    return withoutSentryEntries(Reflect.apply(list, this, [widenLimit(options)]), getLimit(options));
  };
}
__name(hideSentryKeysFromSyncList, "hideSentryKeysFromSyncList");
function hideSentryKeysFromTransaction(transaction) {
  return new Proxy(transaction, { get(target, prop) {
    const original = Reflect.get(target, prop, target);
    if (typeof original !== "function") return original;
    const method = original;
    return prop === "list" ? hideSentryKeysFromList(method).bind(target) : method.bind(target);
  } });
}
__name(hideSentryKeysFromTransaction, "hideSentryKeysFromTransaction");
function withoutSentryEntries(entries, limit) {
  const iterator = entries[Symbol.iterator]();
  let remaining = limit;
  return Object.assign(Object.create(ITERATOR_PROTOTYPE), { next() {
    let result = iterator.next();
    while (!result.done && (remaining < 1 || SENTRY_STORAGE_KEYS.includes(result.value[0]))) result = iterator.next();
    remaining--;
    return result;
  } });
}
__name(withoutSentryEntries, "withoutSentryEntries");
function getLimit(options) {
  const limit = Number(options?.limit);
  return limit >= 1 ? limit : Infinity;
}
__name(getLimit, "getLimit");
function widenLimit(options) {
  const prefix = options?.prefix ?? "";
  const hiddenCount = SENTRY_STORAGE_KEYS.filter((key) => key.startsWith(prefix)).length;
  const limit = getLimit(options) + hiddenCount;
  if (!options || !hiddenCount || limit > MAX_LIST_LIMIT) return options;
  return Object.create(options, { limit: {
    value: limit,
    enumerable: true
  } });
}
__name(widenLimit, "widenLimit");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentDurableObjectSyncKvStorage.js
var SYNC_KV_METHODS_TO_INSTRUMENT = [
  "get",
  "put",
  "delete",
  "list"
];
function instrumentDurableObjectSyncKvStorage(syncKv) {
  return new Proxy(syncKv, { get(target, prop, _receiver) {
    let original = Reflect.get(target, prop, target);
    if (typeof original !== "function") return original;
    if (prop === "list") original = hideSentryKeysFromSyncList(original);
    const methodName = prop;
    if (!SYNC_KV_METHODS_TO_INSTRUMENT.includes(methodName)) return original.bind(target);
    return function(...args) {
      return startSpan$1({
        name: `durable_object_storage_kv_${methodName}`,
        attributes: {
          [Vb]: _e,
          [Wb]: "auto.db.cloudflare.durable_object",
          [as]: "cloudflare-durable-object-sql",
          [za]: methodName
        }
      }, () => {
        return original.apply(target, args);
      });
    };
  } });
}
__name(instrumentDurableObjectSyncKvStorage, "instrumentDurableObjectSyncKvStorage");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/internalSqlQuery.js
function targetsCloudflareInternalTable(querySummary, allowlist, queryText) {
  if (!querySummary) return false;
  const indexedTable = queryText ? CREATE_INDEX_TABLE_RE.exec(queryText)?.groups?.["table"] : void 0;
  if (indexedTable) return isCloudflareInternalTable(indexedTable, allowlist);
  const [, ...tables] = querySummary.split(" ");
  return tables.some((table2) => isCloudflareInternalTable(table2, allowlist));
}
__name(targetsCloudflareInternalTable, "targetsCloudflareInternalTable");
function mayTargetCloudflareInternalTable(query) {
  return INTERNAL_PREFIX_RE.test(query);
}
__name(mayTargetCloudflareInternalTable, "mayTargetCloudflareInternalTable");
var INTERNAL_TABLE_PREFIXES = ["cf_", "pi_"];
var INTERNAL_PREFIX_RE = /\b(?:cf|pi)_/i;
var CREATE_INDEX_TABLE_RE = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+(?:NOT\s+)?EXISTS)?\s+[^\s(,;)]+\s+ON\s+(?<table>[^\s(,;)]+)/i;
function isCloudflareInternalTable(table2, allowlist) {
  const name = table2.toLowerCase();
  if (!INTERNAL_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  return !allowlist?.length || !stringMatchesSomePattern(table2, allowlist, true);
}
__name(isCloudflareInternalTable, "isCloudflareInternalTable");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentSqlStorage.js
var SPAN_ATTRIBUTES = {
  [Vb]: re,
  [Wb]: "auto.db.cloudflare.durable_object_sql",
  [as]: "cloudflare-durable-object-sql",
  [za]: "exec"
};
function instrumentSqlStorage(sql) {
  return new Proxy(sql, { get(target, prop, _receiver) {
    const original = Reflect.get(target, prop, target);
    if (prop !== "exec" || typeof original !== "function") return original;
    return function(...args) {
      const callOriginal = /* @__PURE__ */ __name(() => original.apply(target, args), "callOriginal");
      const [query, ...bindings] = args;
      if (childSpanWillNotBeRecorded() && !mayTargetCloudflareInternalTable(query)) return startSpan$1({
        name: "exec",
        attributes: SPAN_ATTRIBUTES
      }, callOriginal);
      const sanitizedQuery = sanitizeSqlQuery(query);
      const querySummary = getSqlQuerySummary(sanitizedQuery);
      const allowlist = getClient()?.getOptions()?.durableObjectSqlSpanAllowlist;
      if (targetsCloudflareInternalTable(querySummary, allowlist, sanitizedQuery)) return callOriginal();
      return startSpan$1({
        name: querySummary || sanitizedQuery,
        attributes: {
          ...SPAN_ATTRIBUTES,
          [Fa]: sanitizedQuery,
          [ja]: querySummary,
          [Ji]: bindings.length
        }
      }, callOriginal);
    };
  } });
}
__name(instrumentSqlStorage, "instrumentSqlStorage");
function childSpanWillNotBeRecorded() {
  if (!hasSpansEnabled()) return true;
  const activeSpan = getActiveSpan();
  return !!activeSpan && !spanIsSampled(activeSpan);
}
__name(childSpanWillNotBeRecorded, "childSpanWillNotBeRecorded");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentDurableObjectStorage.js
var STORAGE_METHODS_TO_INSTRUMENT = [
  "get",
  "put",
  "delete",
  "list",
  "setAlarm",
  "getAlarm",
  "deleteAlarm"
];
function instrumentDurableObjectStorage(storage, waitUntil) {
  return new Proxy(storage, { get(target, prop, _receiver) {
    let original = Reflect.get(target, prop, target);
    if (prop === "kv" && original != null && "get" in original && "put" in original) return instrumentDurableObjectSyncKvStorage(original);
    if (prop === "sql" && original != null && "databaseSize" in original && "exec" in original) return instrumentSqlStorage(original);
    if (typeof original !== "function") return original;
    if (prop === "transaction") return (closure) => target.transaction((txn) => closure(hideSentryKeysFromTransaction(txn)));
    if (prop === "list") original = hideSentryKeysFromList(original);
    const methodName = prop;
    if (!STORAGE_METHODS_TO_INSTRUMENT.includes(methodName)) return original.bind(target);
    return function(...args) {
      const allowlist = getClient()?.getOptions()?.durableObjectStorageSpanAllowlist;
      const keys = getStorageKeys(methodName, args);
      if (keys && keys.length > 0 && keys.every((key) => targetsCloudflareInternalKey(key, allowlist))) return original.apply(target, args);
      return startSpan$1({
        name: `durable_object_storage_${methodName}`,
        attributes: {
          [Vb]: _e,
          [Wb]: "auto.db.cloudflare.durable_object",
          [as]: "cloudflare.durable_object.storage",
          [za]: methodName
        }
      }, () => {
        const teardown = /* @__PURE__ */ __name(async () => {
          if (methodName === "setAlarm") storeSpanContext(target, "alarm");
        }, "teardown");
        const result = original.apply(target, args);
        if (!isThenable(result)) {
          waitUntil?.(teardown());
          return result;
        }
        return result.then((res) => {
          waitUntil?.(teardown());
          return res;
        }, (e) => {
          throw e;
        });
      });
    };
  } });
}
__name(instrumentDurableObjectStorage, "instrumentDurableObjectStorage");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/isBinding.js
function isJSRPC(item) {
  try {
    return !!item[`__some_property_that_will_never_exist__${Math.random()}`];
  } catch {
    return false;
  }
}
__name(isJSRPC, "isJSRPC");
var isNotJSRPC = /* @__PURE__ */ __name((item) => !isJSRPC(item), "isNotJSRPC");
function isDurableObjectNamespace(item) {
  return item != null && isNotJSRPC(item) && typeof item.idFromName === "function";
}
__name(isDurableObjectNamespace, "isDurableObjectNamespace");
function isQueue(item) {
  return item != null && isNotJSRPC(item) && typeof item.send === "function" && typeof item.sendBatch === "function";
}
__name(isQueue, "isQueue");
function isD1Database(item) {
  return item != null && isNotJSRPC(item) && typeof item.prepare === "function" && typeof item.batch === "function" && typeof item.exec === "function";
}
__name(isD1Database, "isD1Database");
function isAiBinding(item) {
  return item != null && isNotJSRPC(item) && typeof item.run === "function" && typeof item.gateway === "function" && typeof item.toMarkdown === "function";
}
__name(isAiBinding, "isAiBinding");
function isKVNamespace(item) {
  return item != null && isNotJSRPC(item) && typeof item.get === "function" && typeof item.put === "function" && typeof item.list === "function" && typeof item.getWithMetadata === "function";
}
__name(isKVNamespace, "isKVNamespace");
function isR2Bucket(item) {
  return item != null && isNotJSRPC(item) && typeof item.head === "function" && typeof item.put === "function" && typeof item.createMultipartUpload === "function";
}
__name(isR2Bucket, "isR2Bucket");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentD1.js
var patchedStatement = /* @__PURE__ */ new WeakSet();
function instrumentD1PreparedStatementQueries(statement, query) {
  if (patchedStatement.has(statement)) return statement;
  const queryText = query ? sanitizeSqlQuery(query) : void 0;
  statement.first = new Proxy(statement.first, { apply(target, thisArg, args) {
    return startSpan$1(createStartSpanOptions(queryText, "first"), async () => {
      const res = await Reflect.apply(target, thisArg, args);
      createD1Breadcrumb(queryText, "first");
      return res;
    });
  } });
  statement.run = new Proxy(statement.run, { apply(target, thisArg, args) {
    return startSpan$1(createStartSpanOptions(queryText, "run"), async (span) => {
      const d1Response = await Reflect.apply(target, thisArg, args);
      applyD1ReturnObjectToSpan(span, d1Response);
      createD1Breadcrumb(queryText, "run", d1Response);
      return d1Response;
    });
  } });
  statement.all = new Proxy(statement.all, { apply(target, thisArg, args) {
    return startSpan$1(createStartSpanOptions(queryText, "all"), async (span) => {
      const d1Result = await Reflect.apply(target, thisArg, args);
      applyD1ReturnObjectToSpan(span, d1Result);
      createD1Breadcrumb(queryText, "all", d1Result);
      return d1Result;
    });
  } });
  statement.raw = new Proxy(statement.raw, { apply(target, thisArg, args) {
    return startSpan$1(createStartSpanOptions(queryText, "raw"), async (span) => {
      const res = await Reflect.apply(target, thisArg, args);
      span.setAttribute(Xa, args[0]?.columnNames ? Math.max(res.length - 1, 0) : res.length);
      createD1Breadcrumb(queryText, "raw");
      return res;
    });
  } });
  patchedStatement.add(statement);
  return statement;
}
__name(instrumentD1PreparedStatementQueries, "instrumentD1PreparedStatementQueries");
function instrumentD1PreparedStatement(statement, query) {
  statement.bind = new Proxy(statement.bind, { apply(target, thisArg, args) {
    return instrumentD1PreparedStatementQueries(Reflect.apply(target, thisArg, args), query);
  } });
  return instrumentD1PreparedStatementQueries(statement, query);
}
__name(instrumentD1PreparedStatement, "instrumentD1PreparedStatement");
function applyD1ReturnObjectToSpan(span, d1Result) {
  if (!d1Result.success) span.setStatus({ code: SPAN_STATUS_ERROR });
  span.setAttributes(getAttributesFromD1Response(d1Result));
  if ("results" in d1Result && Array.isArray(d1Result.results)) span.setAttribute(Xa, d1Result.results.length);
}
__name(applyD1ReturnObjectToSpan, "applyD1ReturnObjectToSpan");
function getAttributesFromD1Response(d1Result) {
  return {
    [ji]: d1Result.meta.duration,
    [Hi]: d1Result.meta.rows_read,
    [Qi]: d1Result.meta.rows_written
  };
}
__name(getAttributesFromD1Response, "getAttributesFromD1Response");
function createD1Breadcrumb(message2, type, d1Result) {
  addBreadcrumb({
    category: "query",
    message: message2,
    data: {
      ...d1Result ? getAttributesFromD1Response(d1Result) : {},
      [za]: type
    }
  });
}
__name(createD1Breadcrumb, "createD1Breadcrumb");
function createStartSpanOptions(queryText, type) {
  const querySummary = queryText ? getSqlQuerySummary(queryText) : void 0;
  const client = getClient();
  return {
    name: client && hasSpanStreamingEnabled(client) ? querySummary || "cloudflare-d1" : queryText ?? "cloudflare-d1",
    attributes: {
      [Vb]: re,
      [as]: "cloudflare-d1",
      [za]: type,
      [Fa]: queryText,
      [ja]: querySummary,
      [Wb]: "auto.db.cloudflare.d1"
    }
  };
}
__name(createStartSpanOptions, "createStartSpanOptions");
function instrumentPrepare(prepare) {
  return new Proxy(prepare, { apply(target, thisArg, args) {
    const [query] = args;
    return instrumentD1PreparedStatement(Reflect.apply(target, thisArg, args), query);
  } });
}
__name(instrumentPrepare, "instrumentPrepare");
function instrumentBatch(batch) {
  return new Proxy(batch, { apply(target, thisArg, args) {
    const statements = args[0];
    const queryText = statements.map((statement) => statement.statement ?? "").filter(Boolean).map((statement) => sanitizeSqlQuery(statement)).join("\n");
    return startSpan$1({
      name: "D1 batch",
      attributes: {
        [Vb]: re,
        [as]: "cloudflare-d1",
        [za]: "batch",
        [Fa]: queryText || void 0,
        [Ya]: statements.length,
        [Wb]: "auto.db.cloudflare.d1"
      }
    }, async (span) => {
      const res = await Reflect.apply(target, thisArg, args);
      let returnedRows = 0;
      for (const result of res) if (Array.isArray(result.results)) returnedRows += result.results.length;
      span.setAttribute(Xa, returnedRows);
      createD1Breadcrumb("D1 batch", "batch");
      return res;
    });
  } });
}
__name(instrumentBatch, "instrumentBatch");
function instrumentD1Session(session) {
  session.prepare = instrumentPrepare(session.prepare);
  session.batch = instrumentBatch(session.batch);
  return session;
}
__name(instrumentD1Session, "instrumentD1Session");
function _instrumentD1(db) {
  db.prepare = instrumentPrepare(db.prepare);
  db.batch = instrumentBatch(db.batch);
  db.exec = new Proxy(db.exec, { apply(target, thisArg, args) {
    const [query] = args;
    const queryText = query ? sanitizeSqlQuery(query) : void 0;
    return startSpan$1(createStartSpanOptions(queryText, "exec"), async () => {
      const res = await Reflect.apply(target, thisArg, args);
      createD1Breadcrumb(queryText, "exec");
      return res;
    });
  } });
  if ("withSession" in db && typeof db.withSession === "function") db.withSession = new Proxy(db.withSession, { apply(target, thisArg, args) {
    return instrumentD1Session(Reflect.apply(target, thisArg, args));
  } });
  return db;
}
__name(_instrumentD1, "_instrumentD1");
function instrumentD1(db) {
  return ensureInstrumented(db, _instrumentD1);
}
__name(instrumentD1, "instrumentD1");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/rpcMeta.js
var SENTRY_RPC_META_KEY = "__sentry_rpc_meta__";
function isSentryRpcMeta(value) {
  if (!isObjectLike(value) || !(SENTRY_RPC_META_KEY in value)) return false;
  return isObjectLike(value[SENTRY_RPC_META_KEY]);
}
__name(isSentryRpcMeta, "isSentryRpcMeta");
function appendRpcMeta(args) {
  const traceData = getTraceData();
  if (!traceData["sentry-trace"]) return args;
  return [...args, { [SENTRY_RPC_META_KEY]: traceData }];
}
__name(appendRpcMeta, "appendRpcMeta");
function hasRpcMeta(args) {
  return args.length > 0 && isSentryRpcMeta(args[args.length - 1]);
}
__name(hasRpcMeta, "hasRpcMeta");
function extractRpcMeta(args) {
  if (args.length === 0) return { args };
  const last = args[args.length - 1];
  if (isSentryRpcMeta(last)) return {
    args: args.slice(0, -1),
    rpcMeta: last.__sentry_rpc_meta__
  };
  return { args };
}
__name(extractRpcMeta, "extractRpcMeta");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/bindingPropagation.js
var PROPAGATE_TO_NONE = /* @__PURE__ */ __name(() => false, "PROPAGATE_TO_NONE");
function createBindingPropagationResolver(bindings) {
  if (!bindings?.length) return PROPAGATE_TO_NONE;
  return (bindingName) => matchesTracePropagationTargets(bindingName, bindings, true);
}
__name(createBindingPropagationResolver, "createBindingPropagationResolver");
function createRpcPropagationResolver(options) {
  return createBindingPropagationResolver(options?.rpcTracePropagationBindings);
}
__name(createRpcPropagationResolver, "createRpcPropagationResolver");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentFetcher.js
function instrumentFetcher(fetchFn) {
  return function(originalInput, originalInit) {
    const initIsRequest = originalInit instanceof Request;
    const input = initIsRequest ? new Request(originalInput, originalInit) : originalInput;
    const init2 = initIsRequest ? void 0 : originalInit;
    const headers = _INTERNAL_getTracingHeadersForFetchRequest(input, { headers: init2?.headers });
    if (input instanceof Request && init2 === void 0) {
      if (!headers) return fetchFn(input);
      return fetchFn(new Request(input, { headers }));
    }
    return fetchFn(input, {
      ...init2,
      ...headers ? { headers } : {}
    });
  };
}
__name(instrumentFetcher, "instrumentFetcher");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentDurableObjectNamespace.js
var STUB_NON_RPC_METHODS = /* @__PURE__ */ new Set([
  "fetch",
  "connect",
  "dup"
]);
function instrumentDurableObjectNamespace(namespace, propagateRpcTrace = false) {
  return new Proxy(namespace, { get(target, prop, _receiver) {
    const value = Reflect.get(target, prop);
    if (typeof value !== "function") return value;
    if (prop === "get" || prop === "getByName") return function(...args) {
      return instrumentDurableObjectStub(Reflect.apply(value, target, args), propagateRpcTrace);
    };
    if (prop === "jurisdiction") return function(...args) {
      return instrumentDurableObjectNamespace(Reflect.apply(value, target, args), propagateRpcTrace);
    };
    return value.bind(target);
  } });
}
__name(instrumentDurableObjectNamespace, "instrumentDurableObjectNamespace");
function instrumentDurableObjectStub(stub, propagateRpcTrace) {
  const isRpcStub = isJSRPC(stub);
  if (isRpcStub && !propagateRpcTrace) {
    const fetch2 = Reflect.get(stub, "fetch");
    Object.defineProperty(stub, "fetch", {
      value: instrumentFetcher((...args) => Reflect.apply(fetch2, stub, args)),
      configurable: true,
      writable: true
    });
    return stub;
  }
  return new Proxy(stub, { get(target, prop) {
    const value = Reflect.get(target, prop);
    if (prop === "fetch" && typeof value === "function") return instrumentFetcher((...args) => Reflect.apply(value, target, args));
    if (prop === "connect" && typeof value === "function") return (...args) => Reflect.apply(value, target, args);
    if (propagateRpcTrace && typeof value === "function" && typeof prop === "string" && !STUB_NON_RPC_METHODS.has(prop)) return (...args) => Reflect.apply(value, target, appendRpcMeta(args));
    if (!isRpcStub && typeof value === "function") return (...args) => Reflect.apply(value, target, args);
    return value;
  } });
}
__name(instrumentDurableObjectStub, "instrumentDurableObjectStub");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentKV.js
var ORIGIN = "auto.cache.cloudflare.kv";
var OPERATION_SPAN_OPS = {
  get: Te,
  getWithMetadata: Te,
  put: ie,
  delete: Ie,
  list: Te
};
function getCacheKeys(operation, args) {
  if (operation === "list") return;
  const key = args[0];
  if (Array.isArray(key)) return key.map((value) => String(value));
  return typeof key === "string" ? [key] : key == null ? void 0 : [String(key)];
}
__name(getCacheKeys, "getCacheKeys");
function createSpanOptions(bindingName, operation, args) {
  const cacheOperation = OPERATION_SPAN_OPS[operation];
  const cacheOperationName = CACHE_OPERATION_NAMES[cacheOperation];
  const keys = getCacheKeys(operation, args);
  return {
    name: cacheOperation,
    attributes: {
      [Vb]: cacheOperation,
      [Mi]: cacheOperationName,
      [Wb]: ORIGIN,
      ...keys && keys.length > 0 && { [Li]: keys },
      [za]: operation,
      [Pa]: bindingName,
      [as]: "cloudflare-kv"
    }
  };
}
__name(createSpanOptions, "createSpanOptions");
function resolveCacheHit(operation, result) {
  if (operation === "list") return false;
  if (result instanceof Map) return Array.from(result.values()).some((value) => resolveCacheHit(operation, value));
  if (operation === "getWithMetadata" && isObjectLike(result) && "value" in result) return result.value != null;
  return result != null;
}
__name(resolveCacheHit, "resolveCacheHit");
function instrumentKV(kv, bindingName) {
  return new Proxy(kv, { get(target, prop, receiver) {
    if (prop === "get" || prop === "getWithMetadata" || prop === "put" || prop === "delete" || prop === "list") {
      const original = Reflect.get(target, prop, receiver);
      if (typeof original !== "function") return original;
      return function(...args) {
        const operation = prop;
        return startSpan$1(createSpanOptions(bindingName, operation, args), async (span) => {
          const result = await Reflect.apply(original, target, args);
          if (operation === "get" || operation === "getWithMetadata") span.setAttribute(qi, resolveCacheHit(operation, result));
          return result;
        });
      };
    }
    return Reflect.get(target, prop, receiver);
  } });
}
__name(instrumentKV, "instrumentKV");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/queueTraceMeta.js
var SENTRY_QUEUE_TRACE_KEY = "__sentry_queue_trace__";
function isQueueTraceCarrier(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const prototype = Object.getPrototypeOf(body);
  return prototype === Object.prototype || prototype === null;
}
__name(isQueueTraceCarrier, "isQueueTraceCarrier");
function addQueueTraceContext(body, sentryTrace) {
  if (!isQueueTraceCarrier(body) || !sentryTrace || Object.prototype.hasOwnProperty.call(body, SENTRY_QUEUE_TRACE_KEY)) return body;
  return {
    ...body,
    [SENTRY_QUEUE_TRACE_KEY]: sentryTrace
  };
}
__name(addQueueTraceContext, "addQueueTraceContext");
function extractQueueTraceContext(body) {
  if (!isQueueTraceCarrier(body)) return;
  if (!Object.prototype.hasOwnProperty.call(body, SENTRY_QUEUE_TRACE_KEY)) return;
  const sentryTrace = body[SENTRY_QUEUE_TRACE_KEY];
  Reflect.deleteProperty(body, SENTRY_QUEUE_TRACE_KEY);
  if (typeof sentryTrace !== "string") return;
  const traceparentData = extractTraceparentData(sentryTrace);
  if (!traceparentData?.traceId || !traceparentData.parentSpanId) return;
  return {
    traceId: traceparentData.traceId,
    spanId: traceparentData.parentSpanId,
    sampled: traceparentData.parentSampled
  };
}
__name(extractQueueTraceContext, "extractQueueTraceContext");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentQueueProducer.js
var ORIGIN2 = "auto.faas.cloudflare.queue";
function startPublishSpan(options, callback) {
  const { bindingName, bodySize, messageCount } = options;
  return startSpan$1({
    name: `send ${bindingName}`,
    attributes: {
      [Sd]: "cloudflare",
      [id]: bindingName,
      [_d]: "send",
      [yd]: "send",
      [Oc]: messageCount,
      [od]: bodySize,
      [Vb]: Ve,
      [Wb]: ORIGIN2
    }
  }, callback);
}
__name(startPublishSpan, "startPublishSpan");
function getBodySize(body) {
  if (body == null) return;
  if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  try {
    return new TextEncoder().encode(JSON.stringify(body)).byteLength;
  } catch {
    return;
  }
}
__name(getBodySize, "getBodySize");
function getBatchBodySize(messages) {
  return messages.reduce((acc, message2) => {
    const size = getBodySize(message2.body);
    if (size === void 0) return acc;
    return (acc ?? 0) + size;
  }, void 0);
}
__name(getBatchBodySize, "getBatchBodySize");
function instrumentQueueProducer(queue, bindingName, enableTracePropagation = false) {
  return new Proxy(queue, { get(target, prop, receiver) {
    if (prop === "send") {
      const original = Reflect.get(target, prop, receiver);
      return function(message2, options) {
        if (!enableTracePropagation) return startPublishSpan({
          bindingName,
          bodySize: getBodySize(message2)
        }, () => Reflect.apply(original, target, [message2, options]));
        return startPublishSpan({
          bindingName,
          bodySize: void 0
        }, (span) => {
          const tracedMessage = addQueueTraceContext(message2, getTraceData()["sentry-trace"]);
          span.setAttribute(od, getBodySize(tracedMessage));
          return Reflect.apply(original, target, [tracedMessage, options]);
        });
      };
    }
    if (prop === "sendBatch") {
      const original = Reflect.get(target, prop, receiver);
      return function(messages, options) {
        const messageArray = Array.from(messages);
        const messageCount = messageArray.length;
        if (!enableTracePropagation) return startPublishSpan({
          bindingName,
          bodySize: getBatchBodySize(messageArray),
          messageCount
        }, () => Reflect.apply(original, target, [messageArray, options]));
        return startPublishSpan({
          bindingName,
          bodySize: void 0,
          messageCount
        }, (span) => {
          const sentryTrace = getTraceData()["sentry-trace"];
          const tracedMessages = messageArray.map((message2) => ({
            ...message2,
            body: addQueueTraceContext(message2.body, sentryTrace)
          }));
          span.setAttribute(od, getBatchBodySize(tracedMessages));
          return Reflect.apply(original, target, [tracedMessages, options]);
        });
      };
    }
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
__name(instrumentQueueProducer, "instrumentQueueProducer");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentR2.js
var ORIGIN3 = "auto.faas.cloudflare.r2";
var R2_OPERATIONS = {
  get: {
    spanName: "r2_get",
    op: RE,
    operation: "GetObject"
  },
  head: {
    spanName: "r2_head",
    op: tE,
    operation: "HeadObject"
  },
  put: {
    spanName: "r2_put",
    op: TE,
    operation: "PutObject"
  },
  delete: {
    spanName: "r2_delete",
    op: IE,
    operation: "DeleteObject"
  },
  list: {
    spanName: "r2_list",
    op: aE,
    operation: "ListObjects"
  },
  uploadPart: {
    spanName: "r2_uploadPart",
    op: AE,
    operation: "UploadPart"
  },
  abortMultipartUpload: {
    spanName: "r2_abortMultipartUpload",
    op: uE,
    operation: "AbortMultipartUpload"
  },
  createMultipartUpload: {
    spanName: "r2_createMultipartUpload",
    op: UE,
    operation: "CreateMultipartUpload"
  },
  completeMultipartUpload: {
    spanName: "r2_completeMultipartUpload",
    op: oE,
    operation: "CompleteMultipartUpload"
  }
};
function isR2ListOptions(key) {
  return isObjectLike(key) && !Array.isArray(key);
}
__name(isR2ListOptions, "isR2ListOptions");
function createSpanOptions2(bindingName, r2Op, key) {
  const { spanName, op, operation } = R2_OPERATIONS[r2Op];
  const requestKey = Array.isArray(key) ? key.join(", ") : typeof key === "string" ? key : void 0;
  return {
    op,
    name: spanName,
    attributes: {
      [ea]: operation,
      [$i]: bindingName,
      [ia]: requestKey,
      ...isR2ListOptions(key) && key.prefix !== void 0 && { [sa]: key.prefix },
      ...isR2ListOptions(key) && key.delimiter !== void 0 && { [ta]: key.delimiter },
      [Vb]: op,
      [Wb]: ORIGIN3
    }
  };
}
__name(createSpanOptions2, "createSpanOptions");
function instrumentR2MultipartUpload(upload, bindingName) {
  const { key } = upload;
  return new Proxy(upload, { get(target, prop, receiver) {
    if (prop === "uploadPart") {
      const original = Reflect.get(target, prop, receiver);
      return function(...args) {
        const [partNumber] = args;
        const spanOptions = createSpanOptions2(bindingName, "uploadPart", key);
        return startSpan$1({
          ...spanOptions,
          attributes: {
            ...spanOptions.attributes,
            [aa]: partNumber
          }
        }, () => Reflect.apply(original, target, args));
      };
    }
    if (prop === "abort") {
      const original = Reflect.get(target, prop, receiver);
      return function() {
        return startSpan$1(createSpanOptions2(bindingName, "abortMultipartUpload", key), () => Reflect.apply(original, target, []));
      };
    }
    if (prop === "complete") {
      const original = Reflect.get(target, prop, receiver);
      return function(...args) {
        return startSpan$1(createSpanOptions2(bindingName, "completeMultipartUpload", key), () => Reflect.apply(original, target, args));
      };
    }
    return Reflect.get(target, prop, receiver);
  } });
}
__name(instrumentR2MultipartUpload, "instrumentR2MultipartUpload");
function instrumentR2Bucket(bucket, bindingName) {
  return new Proxy(bucket, { get(target, prop, receiver) {
    if (prop === "get" || prop === "head" || prop === "put" || prop === "delete" || prop === "list") {
      const original = Reflect.get(target, prop, receiver);
      return function(...args) {
        const [key] = args;
        return startSpan$1(createSpanOptions2(bindingName, prop, key), () => Reflect.apply(original, target, args));
      };
    }
    if (prop === "createMultipartUpload") {
      const original = Reflect.get(target, prop, receiver);
      return function(...args) {
        const [key] = args;
        return startSpan$1(createSpanOptions2(bindingName, "createMultipartUpload", key), async () => {
          return instrumentR2MultipartUpload(await Reflect.apply(original, target, args), bindingName);
        });
      };
    }
    if (prop === "resumeMultipartUpload") {
      const original = Reflect.get(target, prop, receiver);
      return function(...args) {
        return instrumentR2MultipartUpload(Reflect.apply(original, target, args), bindingName);
      };
    }
    return Reflect.get(target, prop, receiver);
  } });
}
__name(instrumentR2Bucket, "instrumentR2Bucket");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentEnv.js
function isProxyable(item) {
  return isObjectLike(item) || typeof item === "function";
}
__name(isProxyable, "isProxyable");
var instrumentedBindings = /* @__PURE__ */ new WeakMap();
function instrumentEnv(env, options) {
  if (!env || typeof env !== "object") return env;
  const shouldPropagateRpcTrace = createRpcPropagationResolver(options);
  const shouldPropagateQueueTrace = createBindingPropagationResolver(options?.queueTracePropagationBindings);
  return new Proxy(env, { get(target, prop, receiver) {
    const item = Reflect.get(target, prop, receiver);
    if (!isProxyable(item)) return item;
    const cached = instrumentedBindings.get(item);
    if (cached) return cached;
    if (isD1Database(item)) {
      const instrumented2 = instrumentD1(item);
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    if (isQueue(item)) {
      const bindingName = typeof prop === "string" ? prop : String(prop);
      const instrumented2 = instrumentQueueProducer(item, bindingName, shouldPropagateQueueTrace(bindingName));
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    if (isKVNamespace(item)) {
      const instrumented2 = instrumentKV(item, typeof prop === "string" ? prop : String(prop));
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    if (isR2Bucket(item)) {
      const instrumented2 = instrumentR2Bucket(item, typeof prop === "string" ? prop : String(prop));
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    if (isAiBinding(item)) {
      const instrumented2 = instrumentWorkersAiClient(item);
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    const propagateRpcTrace = shouldPropagateRpcTrace(String(prop));
    if (isDurableObjectNamespace(item)) {
      const instrumented2 = instrumentDurableObjectNamespace(item, propagateRpcTrace);
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    if (isJSRPC(item)) {
      const instrumented2 = instrumentServiceStub(item, propagateRpcTrace);
      instrumentedBindings.set(item, instrumented2);
      return instrumented2;
    }
    return item;
  } });
}
__name(instrumentEnv, "instrumentEnv");
function instrumentServiceStub(stub, propagateRpcTrace) {
  return new Proxy(stub, {
    get(target, p2) {
      const value = Reflect.get(target, p2);
      if (p2 === "fetch" && typeof value === "function") return instrumentFetcher((...args) => Reflect.apply(value, target, args));
      if (p2 === "connect" && typeof value === "function") return (...args) => Reflect.apply(value, target, args);
      if (propagateRpcTrace && typeof value === "function" && typeof p2 === "string" && !STUB_NON_RPC_METHODS.has(p2)) return (...args) => Reflect.apply(value, target, appendRpcMeta(args));
      return value;
    },
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, thisArg, args);
      if (isProxyable(result)) {
        const fetch2 = Reflect.get(result, "fetch");
        if (typeof fetch2 === "function") Object.defineProperty(result, "fetch", {
          value: instrumentFetcher((...fetchArgs) => Reflect.apply(fetch2, result, fetchArgs)),
          configurable: true,
          writable: true
        });
      }
      return result;
    }
  });
}
__name(instrumentServiceStub, "instrumentServiceStub");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/instrumentContext.js
var runtimeContexts = /* @__PURE__ */ new WeakMap();
function getRuntimeContext(ctx) {
  return runtimeContexts.get(ctx) ?? ctx;
}
__name(getRuntimeContext, "getRuntimeContext");
function instrumentContext(ctx) {
  if (!ctx) return ctx;
  const overrides = /* @__PURE__ */ new Map();
  const contextPrototype = Object.getPrototypeOf(ctx);
  const prototypeMethodNames = Object.getOwnPropertyNames(contextPrototype);
  const ownPropertyNames = Object.getOwnPropertyNames(ctx);
  const instrumented2 = /* @__PURE__ */ new Set(["constructor"]);
  const descriptors = {};
  for (const methodName of [...ownPropertyNames, ...prototypeMethodNames]) {
    if (instrumented2.has(methodName) || typeof ctx[methodName] !== "function") continue;
    instrumented2.add(methodName);
    descriptors[methodName] = makeOverridableDescriptor(overrides, ctx, methodName);
  }
  if ("storage" in ctx && ctx.storage) {
    const originalStorage = ctx.storage;
    const waitUntil = "waitUntil" in ctx && typeof ctx.waitUntil === "function" ? ctx.waitUntil.bind(ctx) : void 0;
    let instrumentedStorage;
    descriptors.storage = {
      configurable: true,
      enumerable: true,
      get: /* @__PURE__ */ __name(() => {
        if (!instrumentedStorage) instrumentedStorage = instrumentDurableObjectStorage(originalStorage, waitUntil);
        return instrumentedStorage;
      }, "get")
    };
    descriptors.originalStorage = {
      configurable: true,
      enumerable: false,
      get: /* @__PURE__ */ __name(() => originalStorage, "get")
    };
  }
  if ("exports" in ctx) {
    let instrumentedExports;
    descriptors.exports = {
      configurable: true,
      enumerable: true,
      get: /* @__PURE__ */ __name(() => instrumentedExports ?? (instrumentedExports = instrumentEnv(ctx.exports)), "get")
    };
  }
  const instrumentedContext = Object.create(ctx, descriptors);
  runtimeContexts.set(instrumentedContext, getRuntimeContext(ctx));
  return instrumentedContext;
}
__name(instrumentContext, "instrumentContext");
function makeOverridableDescriptor(store, ctx, method) {
  return {
    configurable: true,
    enumerable: true,
    set: /* @__PURE__ */ __name((newValue) => {
      if (typeof newValue == "function") {
        store.set(method, newValue);
        return;
      }
      Reflect.set(ctx, method, newValue);
    }, "set"),
    get: /* @__PURE__ */ __name(() => {
      if (store.has(method)) return store.get(method);
      const methodFunction = Reflect.get(ctx, method);
      if (typeof methodFunction !== "function") return methodFunction;
      return methodFunction.bind(ctx);
    }, "get")
  };
}
__name(makeOverridableDescriptor, "makeOverridableDescriptor");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentEmail.js
function wrapEmailHandler(emailMessage, options, context2, fn2) {
  return withIsolationScope((isolationScope) => {
    const waitUntil = context2.waitUntil.bind(context2);
    setInvocationState(isolationScope, { ctx: context2 });
    const client = init({
      ...options,
      ctx: context2
    });
    isolationScope.setClient(client);
    addCloudResourceContext(isolationScope);
    continueCloudflareTrace(context2);
    return startSpan$1({
      name: "email",
      attributes: {
        [Vb]: Be,
        [Ta]: "email",
        [kr]: "email",
        [Wb]: "auto.faas.cloudflare.email",
        [mg]: "task"
      }
    }, async () => {
      try {
        return await fn2();
      } catch (e) {
        captureException(e, { mechanism: {
          handled: false,
          type: "auto.faas.cloudflare.email"
        } });
        throw e;
      } finally {
        waitUntil(flushAndDispose(client));
      }
    });
  });
}
__name(wrapEmailHandler, "wrapEmailHandler");
function instrumentExportedHandlerEmail(handler, optionsCallback) {
  if (!("email" in handler) || typeof handler.email !== "function") return;
  handler.email = ensureInstrumented(handler.email, (original) => new Proxy(original, { apply(target, thisArg, args) {
    const [emailMessage, env, ctx] = args;
    const context2 = instrumentContext(ctx);
    const options = getFinalOptions(optionsCallback(env), env);
    args[1] = instrumentEnv(env, options);
    args[2] = context2;
    return wrapEmailHandler(emailMessage, options, context2, () => target.apply(thisArg, args));
  } }));
}
__name(instrumentExportedHandlerEmail, "instrumentExportedHandlerEmail");
function wrapWorkerEntrypointEmail(email, options, context2) {
  return new Proxy(email, { apply(target, thisArg, args) {
    const [emailMessage] = args;
    return wrapEmailHandler(emailMessage, options, context2, () => Reflect.apply(target, thisArg, args));
  } });
}
__name(wrapWorkerEntrypointEmail, "wrapWorkerEntrypointEmail");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentFetch.js
function instrumentExportedHandlerFetch(handler, optionsCallback) {
  if (!("fetch" in handler) || typeof handler.fetch !== "function") return;
  handler.fetch = ensureInstrumented(handler.fetch, (original) => new Proxy(original, { apply(target, thisArg, args) {
    const [rawRequest, env, ctx] = args;
    const request = rawRequest;
    if (request.method === "OPTIONS" || request.method === "HEAD") return target.apply(thisArg, args);
    const context2 = instrumentContext(ctx);
    const options = getFinalOptions(optionsCallback(env), env);
    args[1] = instrumentEnv(env, options);
    args[2] = context2;
    return wrapRequestHandlerWithInit({
      options,
      request,
      context: context2
    }, () => target.apply(thisArg, args), init);
  } }));
}
__name(instrumentExportedHandlerFetch, "instrumentExportedHandlerFetch");
function instrumentWorkerEntrypointFetch(instance, options, context2) {
  if (!instance.fetch) return;
  const original = instance.fetch.bind(instance);
  instance.fetch = new Proxy(original, { apply(target, thisArg, args) {
    const [request] = args;
    if (request.method === "OPTIONS" || request.method === "HEAD") return Reflect.apply(target, thisArg, args);
    return wrapRequestHandlerWithInit({
      options,
      request,
      context: context2
    }, () => Reflect.apply(target, thisArg, args), init);
  } });
}
__name(instrumentWorkerEntrypointFetch, "instrumentWorkerEntrypointFetch");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentQueue.js
var import_api4 = __toESM(require_src(), 1);
function extractQueueTraceLinks(batch) {
  const linkedSpans = /* @__PURE__ */ new Set();
  const links = [];
  for (const message2 of batch.messages) {
    const producerContext = extractQueueTraceContext(message2.body);
    if (!producerContext) continue;
    const spanKey = `${producerContext.traceId}-${producerContext.spanId}`;
    if (linkedSpans.has(spanKey)) continue;
    linkedSpans.add(spanKey);
    links.push({
      context: {
        traceId: producerContext.traceId,
        spanId: producerContext.spanId,
        traceFlags: producerContext.sampled ? import_api4.TraceFlags.SAMPLED : import_api4.TraceFlags.NONE
      },
      attributes: { [wb]: "message_origin" }
    });
  }
  return links;
}
__name(extractQueueTraceLinks, "extractQueueTraceLinks");
function wrapQueueHandler(batch, options, context2, fn2) {
  return withIsolationScope((isolationScope) => {
    const waitUntil = context2.waitUntil.bind(context2);
    setInvocationState(isolationScope, { ctx: context2 });
    const client = init({
      ...options,
      ctx: context2
    });
    isolationScope.setClient(client);
    addCloudResourceContext(isolationScope);
    continueCloudflareTrace(context2);
    return startSpan$1({
      name: `process ${batch.queue}`,
      links: extractQueueTraceLinks(batch),
      attributes: {
        [Vb]: He,
        [kr]: "pubsub",
        [id]: batch.queue,
        [Sd]: "cloudflare",
        [_d]: "process",
        [yd]: "process",
        [Oc]: batch.messages.length,
        [md]: batch.messages.reduce((acc, message2) => acc + message2.attempts - 1, 0),
        [Wb]: "auto.faas.cloudflare.queue",
        [mg]: "task"
      }
    }, async () => {
      try {
        return await fn2();
      } catch (e) {
        captureException(e, { mechanism: {
          handled: false,
          type: "auto.faas.cloudflare.queue"
        } });
        throw e;
      } finally {
        waitUntil(flushAndDispose(client));
      }
    });
  });
}
__name(wrapQueueHandler, "wrapQueueHandler");
function instrumentExportedHandlerQueue(handler, optionsCallback) {
  if (!("queue" in handler) || typeof handler.queue !== "function") return;
  handler.queue = ensureInstrumented(handler.queue, (original) => new Proxy(original, { apply(target, thisArg, args) {
    const [batch, env, ctx] = args;
    const context2 = instrumentContext(ctx);
    const options = getFinalOptions(optionsCallback(env), env);
    args[1] = instrumentEnv(env, options);
    args[2] = context2;
    return wrapQueueHandler(batch, options, context2, () => target.apply(thisArg, args));
  } }));
}
__name(instrumentExportedHandlerQueue, "instrumentExportedHandlerQueue");
function instrumentWorkerEntrypointQueue(instance, options, context2) {
  if (!instance.queue) return;
  const original = instance.queue.bind(instance);
  instance.queue = new Proxy(original, { apply(target, thisArg, args) {
    const [batch] = args;
    return wrapQueueHandler(batch, options, context2, () => Reflect.apply(target, thisArg, args));
  } });
}
__name(instrumentWorkerEntrypointQueue, "instrumentWorkerEntrypointQueue");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentScheduled.js
function wrapScheduledHandler(controller, options, context2, fn2) {
  return withIsolationScope((isolationScope) => {
    const waitUntil = context2.waitUntil.bind(context2);
    setInvocationState(isolationScope, { ctx: context2 });
    const client = init({
      ...options,
      ctx: context2
    });
    isolationScope.setClient(client);
    addCloudResourceContext(isolationScope);
    continueCloudflareTrace(context2);
    const description = `Scheduled Cron ${controller.cron}`;
    return startSpan$1({
      name: client && hasSpanStreamingEnabled(client) ? "scheduled" : description,
      attributes: {
        [Vb]: Be,
        [Gm]: description,
        [Ta]: "scheduled",
        [ar]: controller.cron,
        [fr]: new Date(controller.scheduledTime).toISOString(),
        [kr]: "timer",
        [Wb]: "auto.faas.cloudflare.scheduled",
        [mg]: "task"
      }
    }, async () => {
      let finishCheckIn;
      try {
        finishCheckIn = client?.getIntegrationByName("CronTriggers")?.startCheckIn(controller.cron);
      } catch (e) {
        DEBUG_BUILD3 && debug.warn("Failed to send the in_progress cron check-in", e);
      }
      const finish = /* @__PURE__ */ __name((status) => {
        try {
          finishCheckIn?.(status);
        } catch (e) {
          DEBUG_BUILD3 && debug.warn(`Failed to send the ${status} cron check-in`, e);
        }
      }, "finish");
      try {
        const result = await fn2();
        finish("ok");
        return result;
      } catch (e) {
        finish("error");
        captureException(e, { mechanism: {
          handled: false,
          type: "auto.faas.cloudflare.scheduled"
        } });
        throw e;
      } finally {
        waitUntil(flushAndDispose(client));
      }
    });
  });
}
__name(wrapScheduledHandler, "wrapScheduledHandler");
function instrumentExportedHandlerScheduled(handler, optionsCallback) {
  if (!("scheduled" in handler) || typeof handler.scheduled !== "function") return;
  handler.scheduled = ensureInstrumented(handler.scheduled, (original) => new Proxy(original, { apply(target, thisArg, args) {
    const [controller, env, ctx] = args;
    const context2 = instrumentContext(ctx);
    const options = getFinalOptions(optionsCallback(env), env);
    args[1] = instrumentEnv(env, options);
    args[2] = context2;
    return wrapScheduledHandler(controller, options, context2, () => target.apply(thisArg, args));
  } }));
}
__name(instrumentExportedHandlerScheduled, "instrumentExportedHandlerScheduled");
function instrumentWorkerEntrypointScheduled(instance, options, context2) {
  if (!instance.scheduled) return;
  const original = instance.scheduled.bind(instance);
  instance.scheduled = new Proxy(original, { apply(target, thisArg, args) {
    const [controller] = args;
    return wrapScheduledHandler(controller, options, context2, () => Reflect.apply(target, thisArg, args));
  } });
}
__name(instrumentWorkerEntrypointScheduled, "instrumentWorkerEntrypointScheduled");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/worker/instrumentTail.js
var TAIL_METHODS = [
  "tail",
  "trace",
  "tailStream"
];
var MECHANISM_TYPES = {
  tail: "auto.faas.cloudflare.tail",
  trace: "auto.faas.cloudflare.trace",
  tailStream: "auto.faas.cloudflare.tail_stream"
};
function wrapTailHandler(options, context2, method, fn2) {
  return withIsolationScope(async (isolationScope) => {
    const waitUntil = context2.waitUntil.bind(context2);
    setInvocationState(isolationScope, { ctx: context2 });
    const client = init({
      ...options,
      ctx: context2
    });
    isolationScope.setClient(client);
    addCloudResourceContext(isolationScope);
    try {
      return await fn2();
    } catch (e) {
      captureException(e, { mechanism: {
        handled: false,
        type: MECHANISM_TYPES[method]
      } });
      throw e;
    } finally {
      waitUntil(flushAndDispose(client));
    }
  });
}
__name(wrapTailHandler, "wrapTailHandler");
function wrapTailStreamEventHandler(eventHandler, options, context2) {
  const wrap = /* @__PURE__ */ __name((fn2, getThis) => new Proxy(fn2, { apply(target, thisArg, args) {
    return wrapTailHandler(options, context2, "tailStream", () => Reflect.apply(target, getThis(thisArg), args));
  } }), "wrap");
  if (typeof eventHandler === "function") return wrap(eventHandler, (thisArg) => thisArg);
  if (eventHandler && typeof eventHandler === "object") {
    const proxy = new Proxy(eventHandler, { get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? wrap(value, (thisArg) => thisArg === proxy ? target : thisArg) : value;
    } });
    return proxy;
  }
  return eventHandler;
}
__name(wrapTailStreamEventHandler, "wrapTailStreamEventHandler");
function runTailMethod(method, options, context2, invoke) {
  if (method !== "tailStream") return wrapTailHandler(options, context2, method, invoke);
  return wrapTailHandler(options, context2, method, async () => wrapTailStreamEventHandler(await invoke(), options, context2));
}
__name(runTailMethod, "runTailMethod");
function instrumentExportedHandlerTail(handler, optionsCallback) {
  for (const method of TAIL_METHODS) {
    if (!(method in handler)) continue;
    const original = handler[method];
    if (typeof original !== "function") continue;
    handler[method] = ensureInstrumented(original, (original2) => new Proxy(original2, { apply(target, thisArg, args) {
      const [, env, ctx] = args;
      const context2 = instrumentContext(ctx);
      const options = getFinalOptions(optionsCallback(env), env);
      args[1] = instrumentEnv(env, options);
      args[2] = context2;
      return runTailMethod(method, options, context2, () => target.apply(thisArg, args));
    } }));
  }
}
__name(instrumentExportedHandlerTail, "instrumentExportedHandlerTail");
function instrumentWorkerEntrypointTail(instance, options, context2) {
  const methods = instance;
  for (const method of TAIL_METHODS) {
    const original = methods[method];
    if (!original) continue;
    methods[method] = new Proxy(original.bind(instance), { apply(target, thisArg, args) {
      return runTailMethod(method, options, context2, () => Reflect.apply(target, thisArg, args));
    } });
  }
}
__name(instrumentWorkerEntrypointTail, "instrumentWorkerEntrypointTail");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/utils/isCloudflareClass.js
function isCloudflareClass(value, className) {
  if (!value || typeof value !== "function") return false;
  if (value.name === className) return false;
  let proto = value.prototype;
  while (proto) {
    if (proto.constructor?.name === className) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}
__name(isCloudflareClass, "isCloudflareClass");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/wrapMethodWithSentry.js
function resolveOriginalStorage(context2, thisArg) {
  if (isObjectLike(thisArg) && "ctx" in thisArg) {
    const doCtx = thisArg.ctx;
    if (doCtx?.originalStorage) return doCtx.originalStorage;
  }
  if (context2 && "originalStorage" in context2 && context2.originalStorage) return context2.originalStorage;
}
__name(resolveOriginalStorage, "resolveOriginalStorage");
function wrapMethodWithSentry(wrapperOptions, handler, callback, noMark) {
  return ensureInstrumented(handler, (original) => new Proxy(original, { apply(target, thisArg, rawArgs) {
    const { startNewTrace: startNewTrace$1, origin } = wrapperOptions;
    let args = rawArgs;
    let rpcMeta;
    if (wrapperOptions.spanOp === "rpc") {
      const extracted = extractRpcMeta(rawArgs);
      args = extracted.args;
      rpcMeta = extracted.rpcMeta;
    }
    const spanName = typeof wrapperOptions.spanName === "function" ? wrapperOptions.spanName(rpcMeta) : wrapperOptions.spanName;
    const wrappedFunction = /* @__PURE__ */ __name((scope) => {
      const context2 = wrapperOptions.context;
      const invocationState = getInvocationState();
      const waitUntil = invocationState ? getInvocationWaitUntil(invocationState) : context2 ? getOriginalWaitUntil(context2)?.bind(context2) : void 0;
      const storage = resolveOriginalStorage(context2, thisArg);
      let scopeClient = scope.getClient();
      if (startNewTrace$1 || !scopeClient?.getTransport()) {
        const client = init({
          ...wrapperOptions.options,
          ctx: context2
        });
        scope.setClient(client);
        scopeClient = client;
      }
      const clientToDispose = scopeClient;
      const methodName = spanName || "unknown";
      const teardown = /* @__PURE__ */ __name(async () => {
        if (startNewTrace$1 && storage) storeSpanContext(storage, methodName);
        await flushAndDispose(clientToDispose);
      }, "teardown");
      const onFulfilled = /* @__PURE__ */ __name((res) => {
        waitUntil?.(teardown());
        return res;
      }, "onFulfilled");
      const captureAndRethrow = /* @__PURE__ */ __name((e) => {
        captureException(e, { mechanism: {
          type: origin,
          handled: false
        } });
        throw e;
      }, "captureAndRethrow");
      const onRejected = /* @__PURE__ */ __name((e) => {
        try {
          return captureAndRethrow(e);
        } finally {
          waitUntil?.(teardown());
        }
      }, "onRejected");
      continueCloudflareTrace(context2);
      if (!spanName) try {
        if (callback) callback(...args);
        const result = Reflect.apply(target, thisArg, args);
        if (isThenable(result)) return result.then(onFulfilled, onRejected);
        else return onFulfilled(result);
      } catch (e) {
        return onRejected(e);
      }
      const attributes = wrapperOptions.spanOp ? {
        [Vb]: wrapperOptions.spanOp,
        [Wb]: origin,
        ...wrapperOptions.spanOp === Be && { [Ta]: methodName }
      } : {};
      const executeSpan = /* @__PURE__ */ __name(() => {
        return startSpan$1({
          name: methodName,
          attributes
        }, (span) => {
          if (startNewTrace$1 && storage) {
            const storedContext = getStoredSpanContext(storage, methodName);
            if (storedContext) {
              span.addLinks(buildSpanLinks(storedContext));
              const sampledFlag = storedContext.sampled ? "1" : "0";
              span.setAttribute("sentry.previous_trace", `${storedContext.traceId}-${storedContext.spanId}-${sampledFlag}`);
            }
          }
          try {
            const result = Reflect.apply(target, thisArg, args);
            if (isThenable(result)) return result.then(void 0, captureAndRethrow);
            return result;
          } catch (e) {
            return captureAndRethrow(e);
          }
        });
      }, "executeSpan");
      const runWithTeardown = /* @__PURE__ */ __name((run) => {
        let out;
        try {
          out = run();
        } catch (e) {
          waitUntil?.(teardown());
          throw e;
        }
        if (isThenable(out)) return out.then((res) => {
          waitUntil?.(teardown());
          return res;
        }, (e) => {
          waitUntil?.(teardown());
          throw e;
        });
        waitUntil?.(teardown());
        return out;
      }, "runWithTeardown");
      if (rpcMeta) return runWithTeardown(() => continueTrace({
        sentryTrace: rpcMeta["sentry-trace"] || "",
        baggage: rpcMeta.baggage || ""
      }, () => {
        continueCloudflareTrace(context2);
        return executeSpan();
      }));
      if (startNewTrace$1) return runWithTeardown(() => startNewTrace(() => executeSpan()));
      return runWithTeardown(executeSpan);
    }, "wrappedFunction");
    return withInvocationIsolationScope(wrappedFunction, wrapperOptions.context);
  } }), noMark);
}
__name(wrapMethodWithSentry, "wrapMethodWithSentry");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentWorkerEntrypoint.js
var WORKER_ENTRYPOINT_ORIGIN = "auto.faas.cloudflare.worker_entrypoint";
var RESERVED_METHODS = /* @__PURE__ */ new Set([
  "connect",
  "constructor",
  "dup",
  "email",
  "fetch",
  "queue",
  "scheduled",
  "tail",
  "tailStream",
  "test",
  "trace"
]);
function isPrototypeMethod(instance, prop, method) {
  let prototype = Object.getPrototypeOf(instance);
  while (prototype && prototype !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, prop);
    if (descriptor) return descriptor.value === method;
    prototype = Object.getPrototypeOf(prototype);
  }
  return false;
}
__name(isPrototypeMethod, "isPrototypeMethod");
function bindToInstance(instance, proxy, method) {
  return new Proxy(method, { apply(target, thisArg, args) {
    return Reflect.apply(target, thisArg === proxy ? instance : thisArg, args);
  } });
}
__name(bindToInstance, "bindToInstance");
function instrumentMethod(instance, proxy, prop, method, options, context2) {
  const ownDescriptor = Object.getOwnPropertyDescriptor(instance, prop);
  if (ownDescriptor && "value" in ownDescriptor && !ownDescriptor.configurable && !ownDescriptor.writable) return method;
  const boundMethod = bindToInstance(instance, proxy, method);
  if (prop === "email") return wrapWorkerEntrypointEmail(boundMethod, options, context2);
  if (typeof prop !== "string" || RESERVED_METHODS.has(prop) || !isPrototypeMethod(instance, prop, method)) return boundMethod;
  return wrapMethodWithSentry({
    options,
    context: context2,
    spanName: /* @__PURE__ */ __name((rpcMeta) => rpcMeta ? prop : void 0, "spanName"),
    spanOp: SE,
    origin: WORKER_ENTRYPOINT_ORIGIN
  }, boundMethod, void 0, true);
}
__name(instrumentMethod, "instrumentMethod");
function instrumentWorkerEntrypoint(optionsCallback, WorkerEntrypointClass) {
  setAsyncLocalStorageAsyncContextStrategyForWorker();
  const InstrumentedClass = new Proxy(WorkerEntrypointClass, { construct(target, [ctx, env]) {
    const context2 = instrumentContext(ctx);
    const options = getFinalOptions(optionsCallback(env), env);
    const instrumentedEnv = instrumentEnv(env, options);
    const obj = new target(context2, instrumentedEnv);
    if ("ctx" in obj) Object.defineProperty(obj, "ctx", {
      value: context2,
      writable: true,
      enumerable: true,
      configurable: true
    });
    if ("env" in obj) Object.defineProperty(obj, "env", {
      value: instrumentedEnv,
      writable: true,
      enumerable: true,
      configurable: true
    });
    Object.defineProperty(obj, "__SENTRY_CONTEXT__", {
      value: context2,
      enumerable: false,
      writable: false,
      configurable: false
    });
    Object.defineProperty(obj, "__SENTRY_OPTIONS__", {
      value: options,
      enumerable: false,
      writable: false,
      configurable: false
    });
    const entrypoint = obj;
    instrumentWorkerEntrypointFetch(entrypoint, options, context2);
    instrumentWorkerEntrypointScheduled(entrypoint, options, context2);
    instrumentWorkerEntrypointQueue(entrypoint, options, context2);
    instrumentWorkerEntrypointTail(entrypoint, options, context2);
    const methodCache = /* @__PURE__ */ new Map();
    const proxy = new Proxy(obj, { get(instance, prop) {
      const value = Reflect.get(instance, prop, instance);
      if (typeof value !== "function") return value;
      const method = value;
      const cached = methodCache.get(prop);
      if (cached?.source === method) return cached.wrapped;
      const wrapped = instrumentMethod(instance, proxy, prop, method, options, context2);
      methodCache.set(prop, {
        source: method,
        wrapped
      });
      return wrapped;
    } });
    return proxy;
  } });
  markAsInstrumented(InstrumentedClass);
  return InstrumentedClass;
}
__name(instrumentWorkerEntrypoint, "instrumentWorkerEntrypoint");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/withSentry.js
function withSentry(optionsCallback, handler) {
  if (isCloudflareClass(handler, "WorkerEntrypoint")) return instrumentWorkerEntrypoint(optionsCallback, handler);
  setAsyncLocalStorageAsyncContextStrategyForWorker();
  try {
    instrumentExportedHandlerFetch(handler, optionsCallback);
    instrumentExportedHandlerScheduled(handler, optionsCallback);
    instrumentExportedHandlerEmail(handler, optionsCallback);
    instrumentExportedHandlerQueue(handler, optionsCallback);
    instrumentExportedHandlerTail(handler, optionsCallback);
  } catch {
  }
  return handler;
}
__name(withSentry, "withSentry");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/instrumentations/instrumentDurableObjectHandlers.js
function instrumentDurableObjectHandlers(obj, options, context2) {
  if (obj.fetch && typeof obj.fetch === "function") setInstanceHandler(obj, "fetch", ensureInstrumented(obj.fetch.bind(obj), (original) => new Proxy(original, { apply(target, thisArg, args) {
    return wrapRequestHandlerWithInit({
      options,
      request: args[0],
      context: context2
    }, () => {
      return Reflect.apply(target, thisArg, args);
    }, init);
  } })));
  if (obj.alarm && typeof obj.alarm === "function") setInstanceHandler(obj, "alarm", wrapMethodWithSentry({
    options,
    context: context2,
    spanName: "alarm",
    spanOp: Be,
    startNewTrace: true,
    origin: "auto.faas.cloudflare.durable_object"
  }, obj.alarm.bind(obj)));
  if (obj.webSocketMessage && typeof obj.webSocketMessage === "function") setInstanceHandler(obj, "webSocketMessage", wrapMethodWithSentry({
    options,
    context: context2,
    spanName: "webSocketMessage",
    spanOp: sE,
    origin: "auto.faas.cloudflare.durable_object"
  }, obj.webSocketMessage.bind(obj)));
  if (obj.webSocketClose && typeof obj.webSocketClose === "function") setInstanceHandler(obj, "webSocketClose", wrapMethodWithSentry({
    options,
    context: context2,
    spanName: "webSocketClose",
    spanOp: sE,
    origin: "auto.faas.cloudflare.durable_object"
  }, obj.webSocketClose.bind(obj)));
  if (obj.webSocketError && typeof obj.webSocketError === "function") setInstanceHandler(obj, "webSocketError", wrapMethodWithSentry({
    options,
    context: context2,
    spanName: "webSocketError",
    spanOp: sE,
    origin: "auto.faas.cloudflare.durable_object"
  }, obj.webSocketError.bind(obj), (_, error2) => captureException(error2, { mechanism: {
    type: "auto.faas.cloudflare.durable_object_websocket",
    handled: false
  } })));
}
__name(instrumentDurableObjectHandlers, "instrumentDurableObjectHandlers");
function setInstanceHandler(obj, name, handler) {
  const descriptor = Object.getOwnPropertyDescriptor(obj, name);
  try {
    if (descriptor?.writable === false) Object.defineProperty(obj, name, {
      value: handler,
      writable: true,
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable
    });
    else obj[name] = handler;
  } catch (error2) {
    DEBUG_BUILD3 && debug.warn(`Failed to instrument Durable Object handler "${name}"`, error2);
  }
}
__name(setInstanceHandler, "setInstanceHandler");

// ../../node_modules/@sentry/cloudflare/build/esm/prod/durableobject.js
function constructInstrumentedDurableObject(target, ctx, env, newTarget, optionsCallback, beforeConstruction) {
  setAsyncLocalStorageAsyncContextStrategyForWorker();
  const options = getFinalOptions(optionsCallback(env), env);
  const context2 = instrumentContext(ctx);
  const instrumentedEnv = instrumentEnv(env, options);
  const prototype = newTarget.prototype ?? target.prototype;
  beforeConstruction?.(prototype);
  const cachedFrameworkManagedMethods = frameworkManagedMethodsCache.get(prototype);
  const methodsBeforeConstruction = cachedFrameworkManagedMethods ? void 0 : resolveMethodsBeforeFirstConstruction(prototype);
  const obj = withConstructionIsolationScope(() => {
    if (options.cacheClient !== false) {
      init({ ...options });
      flushDeferredChannelEvents();
    }
    return Reflect.construct(target, [context2, instrumentedEnv], newTarget);
  });
  const frameworkManagedMethods = resolveFrameworkManagedMethods(prototype, obj, methodsBeforeConstruction, cachedFrameworkManagedMethods);
  instrumentDurableObjectHandlers(obj, options, context2);
  return {
    obj,
    options,
    context: context2,
    frameworkManagedMethods
  };
}
__name(constructInstrumentedDurableObject, "constructInstrumentedDurableObject");
var frameworkManagedMethodsCache = /* @__PURE__ */ new WeakMap();
var methodsBeforeFirstConstructionCache = /* @__PURE__ */ new WeakMap();
function resolveMethodsBeforeFirstConstruction(prototype) {
  let methods = methodsBeforeFirstConstructionCache.get(prototype);
  if (!methods) {
    methods = resolvePrototypeMethods(prototype);
    methodsBeforeFirstConstructionCache.set(prototype, methods);
  }
  return methods;
}
__name(resolveMethodsBeforeFirstConstruction, "resolveMethodsBeforeFirstConstruction");
function resolvePrototypeMethods(prototype) {
  const methods = /* @__PURE__ */ new Map();
  for (let current = prototype; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) for (const name of Object.getOwnPropertyNames(current)) {
    if (name === "constructor" || methods.has(name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor && typeof descriptor.value === "function") methods.set(name, descriptor.value);
  }
  return methods;
}
__name(resolvePrototypeMethods, "resolvePrototypeMethods");
function resolveFrameworkManagedMethods(prototype, obj, methodsBeforeConstruction, cached) {
  if (cached) return cached;
  const methodsAfterConstruction = resolvePrototypeMethods(Object.getPrototypeOf(obj));
  const managed = /* @__PURE__ */ new Set();
  for (const [name, method] of methodsAfterConstruction) {
    const before = methodsBeforeConstruction?.get(name);
    if (before && before !== method) managed.add(name);
  }
  frameworkManagedMethodsCache.set(prototype, managed);
  methodsBeforeFirstConstructionCache.delete(prototype);
  return managed;
}
__name(resolveFrameworkManagedMethods, "resolveFrameworkManagedMethods");
var RESERVED_RPC_METHOD_NAMES = /* @__PURE__ */ new Set([
  "constructor",
  "fetch",
  "connect",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
  "dup"
]);
var rpcInstanceStates = /* @__PURE__ */ new WeakMap();
function finalizeWithRpcInstrumentation(obj, options, context2, excludedMethods) {
  rpcInstanceStates.set(obj, {
    options,
    context: context2
  });
  instrumentPrototypeRpcMethods(obj, excludedMethods);
  return obj;
}
__name(finalizeWithRpcInstrumentation, "finalizeWithRpcInstrumentation");
function getRpcMethodDescriptor(obj, prototype, methodName, excludedMethods) {
  if (RESERVED_RPC_METHOD_NAMES.has(methodName) || Object.prototype.hasOwnProperty.call(obj, methodName) || excludedMethods?.has(methodName)) return;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, methodName);
  if (!descriptor || typeof descriptor.value !== "function" || getInstrumented(descriptor.value)) return;
  return descriptor;
}
__name(getRpcMethodDescriptor, "getRpcMethodDescriptor");
var lockedRpcMethodWrappers = /* @__PURE__ */ new WeakMap();
function instrumentPrototypeRpcMethods(obj, excludedMethods) {
  const instancePrototype = Object.getPrototypeOf(obj);
  let lockedWrappers = instancePrototype ? lockedRpcMethodWrappers.get(instancePrototype) : void 0;
  const seenNames = /* @__PURE__ */ new Set();
  let prototype = instancePrototype;
  while (prototype && prototype !== Object.prototype) {
    for (const methodName of Object.getOwnPropertyNames(prototype)) {
      const isOverridden = seenNames.has(methodName);
      seenNames.add(methodName);
      const descriptor = getRpcMethodDescriptor(obj, prototype, methodName, excludedMethods);
      if (!descriptor) continue;
      if (!descriptor.writable && !descriptor.configurable) {
        if (!isOverridden && !(lockedWrappers && Object.prototype.hasOwnProperty.call(lockedWrappers, methodName))) {
          if (!lockedWrappers) {
            lockedWrappers = Object.create(instancePrototype);
            lockedRpcMethodWrappers.set(instancePrototype, lockedWrappers);
          }
          const wrapped2 = createRpcPrototypeWrapper(methodName, descriptor.value);
          Object.defineProperty(lockedWrappers, methodName, {
            ...descriptor,
            value: wrapped2
          });
          markAsInstrumented(wrapped2);
        }
        continue;
      }
      const wrapped = createRpcPrototypeWrapper(methodName, descriptor.value);
      try {
        Object.defineProperty(prototype, methodName, {
          ...descriptor,
          value: wrapped
        });
      } catch {
      }
      markAsInstrumented(wrapped);
    }
    prototype = Object.getPrototypeOf(prototype);
  }
  if (lockedWrappers) Reflect.setPrototypeOf(obj, lockedWrappers);
}
__name(instrumentPrototypeRpcMethods, "instrumentPrototypeRpcMethods");
function getInstrumentedRpcMethod(state, methodName, originalMethod) {
  const instrumentedMethods = state.instrumentedMethods ?? (state.instrumentedMethods = /* @__PURE__ */ new Map());
  let instrumented2 = instrumentedMethods.get(methodName);
  if (!instrumented2) {
    instrumented2 = wrapMethodWithSentry({
      options: state.options,
      context: state.context,
      spanName: /* @__PURE__ */ __name((rpcMeta) => rpcMeta ? methodName : void 0, "spanName"),
      spanOp: SE,
      origin: "auto.faas.cloudflare.durable_object"
    }, originalMethod, void 0, true);
    instrumentedMethods.set(methodName, instrumented2);
  }
  return instrumented2;
}
__name(getInstrumentedRpcMethod, "getInstrumentedRpcMethod");
function createRpcPrototypeWrapper(methodName, originalMethod, isAsync = false) {
  const invoke = /* @__PURE__ */ __name(function(...args) {
    const traced = hasRpcMeta(args);
    if (!traced && getIsolationScope() !== getDefaultIsolationScope()) return Reflect.apply(originalMethod, this, args);
    const state = isObjectLike(this) ? rpcInstanceStates.get(this) : void 0;
    if (!state) return Reflect.apply(originalMethod, this, args);
    const instrumented2 = getInstrumentedRpcMethod(state, methodName, originalMethod);
    if (traced) return Reflect.apply(instrumented2, this, args);
    return startNewTrace(() => Reflect.apply(instrumented2, this, args));
  }, "invoke");
  const wrapper = isAsync ? async function(...args) {
    return Reflect.apply(invoke, this, args);
  } : invoke;
  Object.defineProperties(wrapper, {
    name: {
      value: originalMethod.name,
      configurable: true
    },
    length: {
      value: originalMethod.length,
      configurable: true
    }
  });
  return wrapper;
}
__name(createRpcPrototypeWrapper, "createRpcPrototypeWrapper");
function instrumentDurableObjectWithSentry(optionsCallback, DurableObjectClass) {
  const InstrumentedClass = new Proxy(DurableObjectClass, { construct(target, [ctx, env], newTarget) {
    const { obj, options, context: context2, frameworkManagedMethods } = constructInstrumentedDurableObject(target, ctx, env, newTarget, optionsCallback);
    return finalizeWithRpcInstrumentation(obj, options, context2, frameworkManagedMethods);
  } });
  markAsInstrumented(InstrumentedClass);
  return InstrumentedClass;
}
__name(instrumentDurableObjectWithSentry, "instrumentDurableObjectWithSentry");
var AsyncFunction = Object.getPrototypeOf(async function() {
}).constructor;

// src/deliveryIssues.ts
var lastReport = /* @__PURE__ */ new Map();
var bursts = /* @__PURE__ */ new Map();
var lastMessage = "";
function deliveryFailed(operation, stage, reason, retry, sustained = false) {
  try {
    const now = Date.now();
    const key = [operation, stage, reason, retry].join(":");
    if (sustained) {
      const recent = [...bursts.get(key) ?? [], now].slice(-3);
      bursts.set(key, recent);
      if (recent.length < 3 || now - recent[0] > (retry === "held" || retry === "next_tick" ? 90 : 10) * 6e4) return;
    }
    if (now - (lastReport.get(key) ?? -Infinity) < 36e5) return;
    lastReport.set(key, now);
    const issue = "webhook_relay." + operation + "_failed";
    lastMessage = lastMessage === key ? key + ":repeat" : key;
    withScope((scope) => {
      scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment }, hint) => {
        hint.attachments = [];
        return {
          event_id,
          timestamp,
          platform,
          release,
          dist,
          environment,
          message: issue,
          level: "warning",
          fingerprint: [issue],
          tags: { worker: "ade-github-webhook-relay", operation, stage, reason, retry, outcome: sustained ? "repeated" : "failed" }
        };
      });
      captureMessage(lastMessage, "warning");
    });
  } catch {
  }
}
__name(deliveryFailed, "deliveryFailed");

// src/betaTimer.ts
var WORKFLOW_URL = "https://api.github.com/repos/arul28/DAEX/actions/workflows/beta.yml";
async function checkResponse(response, step) {
  if (response.ok) return true;
  const rateLimited = response.status === 429 || response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
  if (response.status >= 500 || rateLimited) {
    console.warn("beta_timer.github_unavailable", { step, status: response.status, rateLimited });
    return false;
  }
  let reason = "";
  try {
    const body = await response.json();
    if (typeof body.message === "string") reason = body.message.replace(/\s+/g, " ").slice(0, 160);
  } catch {
  }
  throw new Error(`beta timer: GitHub answered ${response.status} to ${step}${reason ? `: ${reason}` : ""}`);
}
__name(checkResponse, "checkResponse");
async function runBetaTimer(env) {
  const token = env.GITHUB_BETA_DISPATCH_TOKEN?.trim();
  if (!token) {
    console.log("beta_timer.no_token");
    return;
  }
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "ade-github-webhook-relay",
    "x-github-api-version": "2022-11-28"
  };
  const workflow = await fetch(WORKFLOW_URL, { headers });
  if (!await checkResponse(workflow, "read the workflow")) return;
  const { state } = await workflow.json();
  if (state !== "active") {
    console.log("beta_timer.paused", { state: state ?? null });
    return;
  }
  const runs = await fetch(`${WORKFLOW_URL}/runs?per_page=10`, { headers });
  if (!await checkResponse(runs, "list runs")) return;
  const { workflow_runs: recent = [] } = await runs.json();
  if (recent.some((run) => run.status !== "completed" && !run.display_title?.startsWith("Beta preview"))) {
    console.log("beta_timer.run_active");
    return;
  }
  const dispatch = await fetch(`${WORKFLOW_URL}/dispatches`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ref: "main" })
  });
  if (!await checkResponse(dispatch, "start the workflow")) return;
  console.log("beta_timer.dispatched");
}
__name(runBetaTimer, "runBetaTimer");

// src/repoEventsDurableObject.ts
var BROADCAST_DEBOUNCE_MS = 1e3;
var SUBSCRIPTION_LIFETIME_MS = 4 * 60 * 6e4;
var SUBSCRIPTION_EXPIRED_CLOSE_CODE = 4401;
var PENDING_BROADCAST_STORAGE_KEY = "pendingBroadcastRepo";
var PENDING_TOPIC_FRAME_STORAGE_KEY = "pendingBroadcastTopicFrame";
var MAX_TOPIC_LENGTH = 512;
var MAX_TOPIC_FRAME_BYTES = 4 * 1024;
var MAX_SUBSCRIBERS_PER_DO = 128;
var SUBSCRIPTION_EVICTED_CLOSE_CODE = 4429;
function isValidTopic(topic) {
  return topic.length > 0 && topic.length <= MAX_TOPIC_LENGTH && (topic.startsWith("linear-account:") || topic.startsWith("linear-org:") || topic.startsWith("hooks-account:"));
}
__name(isValidTopic, "isValidTopic");
function json(value, init2 = {}) {
  return new Response(JSON.stringify(value), {
    ...init2,
    headers: { "content-type": "application/json", ...init2.headers ?? {} }
  });
}
__name(json, "json");
function text(value, status = 200) {
  return new Response(value, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" }
  });
}
__name(text, "text");
var RepoEventsDurableObject = class {
  constructor(state) {
    this.state = state;
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  state;
  static {
    __name(this, "RepoEventsDurableObject");
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/subscribe") return await this.subscribe(request, url);
    if (url.pathname === "/notify") return await this.notify(request);
    return text("not found", 404);
  }
  async subscribe(request, url) {
    if (request.method !== "GET") return text("method not allowed", 405);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return text("expected websocket", 426);
    }
    const topic = url.searchParams.get("topic")?.trim() ?? "";
    const repo = url.searchParams.get("repo")?.trim() ?? "";
    if (topic) {
      if (!isValidTopic(topic)) return json({ ok: false, error: "topic is invalid" }, { status: 400 });
    } else if (!repo.includes("/")) {
      return json({ ok: false, error: "repo is required" }, { status: 400 });
    }
    const existing = this.state.getWebSockets("subscriber");
    if (existing.length >= MAX_SUBSCRIBERS_PER_DO) {
      const overflow = existing.length - MAX_SUBSCRIBERS_PER_DO + 1;
      for (const oldest of existing.slice(0, overflow)) {
        try {
          oldest.close(SUBSCRIPTION_EVICTED_CLOSE_CODE, "too many subscribers");
        } catch {
        }
      }
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const expiresAt = Date.now() + SUBSCRIPTION_LIFETIME_MS;
    this.state.acceptWebSocket(server, ["subscriber", topic ? `topic:${topic}` : `repo:${repo.toLowerCase()}`]);
    server.serializeAttachment({ expiresAt });
    await this.ensureAlarmBy(expiresAt);
    return new Response(null, { status: 101, webSocket: client });
  }
  async notify(request) {
    if (request.method !== "POST") return text("method not allowed", 405);
    let repo = "";
    let topic = "";
    let topicFrame = null;
    try {
      const body = await request.json();
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const record = body;
        const value = record.repo;
        repo = typeof value === "string" ? value.trim() : "";
        topic = typeof record.topic === "string" ? record.topic.trim() : "";
        const frame = record.frame;
        if (frame && typeof frame === "object" && !Array.isArray(frame)) topicFrame = JSON.stringify(frame);
      }
    } catch {
      return json({ ok: false, error: "invalid json" }, { status: 400 });
    }
    if (topic) {
      if (!isValidTopic(topic)) return json({ ok: false, error: "topic is invalid" }, { status: 400 });
      if (!topicFrame || topicFrame.length > MAX_TOPIC_FRAME_BYTES) {
        return json({ ok: false, error: "frame is required" }, { status: 400 });
      }
      const frame = topicFrame;
      await this.state.storage.transaction(async (transaction) => {
        const pending = await transaction.get(PENDING_TOPIC_FRAME_STORAGE_KEY);
        if (!pending) await transaction.put(PENDING_TOPIC_FRAME_STORAGE_KEY, frame);
      });
      await this.ensureAlarmBy(Date.now() + BROADCAST_DEBOUNCE_MS);
      return json({ ok: true }, { status: 202 });
    }
    if (!repo.includes("/")) return json({ ok: false, error: "repo is required" }, { status: 400 });
    await this.state.storage.transaction(async (transaction) => {
      const pending = await transaction.get(PENDING_BROADCAST_STORAGE_KEY);
      if (!pending) await transaction.put(PENDING_BROADCAST_STORAGE_KEY, repo);
    });
    await this.ensureAlarmBy(Date.now() + BROADCAST_DEBOUNCE_MS);
    return json({ ok: true }, { status: 202 });
  }
  async ensureAlarmBy(deadline) {
    const current = await this.state.storage.getAlarm();
    if (current === null || current <= Date.now() || current > deadline) {
      await this.state.storage.setAlarm(deadline);
    }
  }
  async alarm() {
    const { repo, topicFrame } = await this.state.storage.transaction(async (transaction) => {
      const pending = await transaction.get(PENDING_BROADCAST_STORAGE_KEY) ?? null;
      if (pending) await transaction.delete(PENDING_BROADCAST_STORAGE_KEY);
      const pendingTopicFrame = await transaction.get(PENDING_TOPIC_FRAME_STORAGE_KEY) ?? null;
      if (pendingTopicFrame) await transaction.delete(PENDING_TOPIC_FRAME_STORAGE_KEY);
      return { repo: pending, topicFrame: pendingTopicFrame };
    });
    const now = Date.now();
    let earliestExpiry = null;
    const frame = repo ? JSON.stringify({ t: "github_delivery", repo }) : topicFrame;
    for (const socket of this.state.getWebSockets("subscriber")) {
      const attachment = socket.deserializeAttachment();
      if (!attachment || attachment.expiresAt <= now) {
        try {
          socket.close(SUBSCRIPTION_EXPIRED_CLOSE_CODE, "subscription expired");
        } catch {
        }
        continue;
      }
      earliestExpiry = earliestExpiry === null ? attachment.expiresAt : Math.min(earliestExpiry, attachment.expiresAt);
      if (frame) {
        try {
          socket.send(frame);
        } catch {
        }
      }
    }
    if (earliestExpiry !== null) await this.ensureAlarmBy(earliestExpiry);
  }
  webSocketMessage(_socket, _message) {
  }
  webSocketClose(_socket, _code, _reason, _wasClean) {
  }
  webSocketError(_socket, _error) {
  }
};

// ../worker-common/src/cloudflareTransient.ts
var TRANSIENT_KINDS = [
  [/Durable Object reset because its code was updated/, "durable-object-code-updated"],
  [/D1 DB reset because its code was updated/i, "d1-code-updated"],
  [/D1 DB is overloaded/, "d1-overloaded"],
  // The whole Cloudflare account's D1 work is over its limit, not one
  // database: every Worker's queries count. It asks callers to back off.
  [/generating too much load on D1/, "d1-account-overloaded"],
  // Both wordings Cloudflare uses: "storage caused object to be reset" and
  // "storage operation exceeded timeout which caused object to be reset".
  [/D1 DB storage (?:operation exceeded timeout which )?caused object to be reset/, "d1-storage-reset"],
  [/D1_ERROR: internal error/, "d1-internal-error"],
  [/D1_ERROR:[^\n]*Durable Object instance is no longer active/, "d1-connection-closed"],
  [/Cannot resolve D1 DB due to transient issue/, "d1-transient"],
  // A migration or import running against the database (a deploy applying
  // its migrations): D1 refuses queries until it finishes, within seconds.
  [/D1_ERROR: Currently processing a long-running import/, "d1-import-in-progress"],
  [/Durable Object storage/, "durable-object-storage"],
  [/Durable Object instance is no longer active/, "durable-object-inactive"],
  [/Durable Object is overloaded/, "durable-object-overloaded"],
  [/internal error; reference =/i, "cloudflare-internal-error"],
  [/Network connection lost/, "network-connection-lost"]
];
function cloudflareTransientKindOfText(text3) {
  return TRANSIENT_KINDS.find(([pattern]) => pattern.test(text3))?.[1] ?? null;
}
__name(cloudflareTransientKindOfText, "cloudflareTransientKindOfText");
function cloudflareTransientKind(error2) {
  let current = error2;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current;
    if (candidate.overloaded === true) return "durable-object-overloaded";
    const kind = typeof candidate.message === "string" ? cloudflareTransientKindOfText(candidate.message) : null;
    if (kind) return kind;
    if (candidate.retryable === true) return "cloudflare-retryable";
    current = candidate.cause;
  }
  return null;
}
__name(cloudflareTransientKind, "cloudflareTransientKind");
var BACK_OFF_KINDS = /* @__PURE__ */ new Set([
  "durable-object-overloaded",
  "d1-overloaded",
  "d1-account-overloaded"
]);
function isRetryableCloudflareError(error2) {
  const kind = cloudflareTransientKind(error2);
  return kind != null && !BACK_OFF_KINDS.has(kind);
}
__name(isRetryableCloudflareError, "isRetryableCloudflareError");
var RETRY_ATTEMPTS = 3;
var RETRY_BASE_DELAY_MS = 100;
async function withCloudflareRetry(operation) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error2) {
      if (attempt >= RETRY_ATTEMPTS || !isRetryableCloudflareError(error2)) throw error2;
      const base = RETRY_BASE_DELAY_MS * 4 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, base + Math.random() * base));
    }
  }
}
__name(withCloudflareRetry, "withCloudflareRetry");
var READ_ONLY_SQL = /^\s*select\b/i;
var ReadRetryStatement = class _ReadRetryStatement {
  constructor(inner, readOnly) {
    this.inner = inner;
    this.readOnly = readOnly;
  }
  inner;
  readOnly;
  static {
    __name(this, "ReadRetryStatement");
  }
  bind(...values) {
    return new _ReadRetryStatement(this.inner.bind(...values), this.readOnly);
  }
  first(column) {
    return this.call(() => column === void 0 ? this.inner.first() : this.inner.first(column));
  }
  all() {
    return this.call(() => this.inner.all());
  }
  run() {
    return this.call(() => this.inner.run());
  }
  raw(options) {
    return this.call(() => this.inner.raw(options));
  }
  call(operation) {
    return this.readOnly ? withCloudflareRetry(operation) : operation();
  }
};
var unwrapStatement = /* @__PURE__ */ __name((statement) => statement instanceof ReadRetryStatement ? statement.inner : statement, "unwrapStatement");
var retryingDatabases = /* @__PURE__ */ new WeakMap();
var wrappers = /* @__PURE__ */ new WeakSet();
function retryD1Reads(db) {
  if (!db || wrappers.has(db)) return db;
  const cached = retryingDatabases.get(db);
  if (cached) return cached;
  const wrapped = {
    prepare: /* @__PURE__ */ __name((sql) => new ReadRetryStatement(db.prepare(sql), READ_ONLY_SQL.test(sql)), "prepare"),
    batch: /* @__PURE__ */ __name((statements) => {
      const inner = statements.map(unwrapStatement);
      const readOnly = statements.every((statement) => statement instanceof ReadRetryStatement && statement.readOnly);
      return readOnly ? withCloudflareRetry(() => db.batch(inner)) : db.batch(inner);
    }, "batch"),
    exec: /* @__PURE__ */ __name((query) => db.exec(query), "exec"),
    dump: /* @__PURE__ */ __name(() => db.dump(), "dump"),
    withSession: /* @__PURE__ */ __name((constraintOrBookmark) => db.withSession(constraintOrBookmark), "withSession")
  };
  wrappers.add(wrapped);
  retryingDatabases.set(db, wrapped);
  return wrapped;
}
__name(retryD1Reads, "retryD1Reads");
var TRANSIENT_RETRY_AFTER_SECONDS = 5;
function transientUnavailableResponse(headers = {}) {
  return new Response(
    JSON.stringify({ ok: false, error: "temporarily unavailable", code: "cloudflare_transient" }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "retry-after": String(TRANSIENT_RETRY_AFTER_SECONDS),
        ...headers
      }
    }
  );
}
__name(transientUnavailableResponse, "transientUnavailableResponse");
function logCloudflareTransient(worker, kind, path, error2) {
  const message2 = error2 instanceof Error ? error2.message : String(error2);
  console.warn(JSON.stringify({
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    svc: worker,
    kind: "cloudflare_transient",
    transient: kind,
    path,
    message: message2.slice(0, 120)
  }));
}
__name(logCloudflareTransient, "logCloudflareTransient");

// ../worker-common/src/crypto.ts
var encoder = new TextEncoder();
function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(toHex, "toHex");
async function sha256Hex(value) {
  return toHex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : value));
}
__name(sha256Hex, "sha256Hex");
function constantTimeEqual(left, right) {
  const a = encoder.encode(left);
  const b2 = encoder.encode(right);
  let diff = a.length ^ b2.length;
  const length = Math.max(a.length, b2.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b2[index] ?? 0);
  }
  return diff === 0;
}
__name(constantTimeEqual, "constantTimeEqual");

// src/shared.ts
var DEFAULT_EVENT_LIMIT = 100;
var MAX_EVENT_LIMIT = 500;
var lastRunByTask = /* @__PURE__ */ new WeakMap();
function claimPeriodicRun(db, task, intervalMs) {
  let byTask = lastRunByTask.get(db);
  if (!byTask) {
    byTask = /* @__PURE__ */ new Map();
    lastRunByTask.set(db, byTask);
  }
  const now = Date.now();
  if (now - (byTask.get(task) ?? Number.NEGATIVE_INFINITY) < intervalMs) return false;
  byTask.set(task, now);
  return true;
}
__name(claimPeriodicRun, "claimPeriodicRun");
var encoder2 = new TextEncoder();
function json2(value, init2 = {}) {
  return new Response(JSON.stringify(value), {
    ...init2,
    headers: {
      "content-type": "application/json",
      ...init2.headers ?? {}
    }
  });
}
__name(json2, "json");
function text2(value, status = 200) {
  return new Response(value, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" }
  });
}
__name(text2, "text");
function requireWebSocketUpgrade(request) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return text2("expected websocket", 426);
  }
  return null;
}
__name(requireWebSocketUpgrade, "requireWebSocketUpgrade");
function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
__name(isRecord, "isRecord");
function contentLengthExceedsLimit(headers, limit) {
  const value = headers.get("content-length")?.trim();
  if (!value || !/^\d+$/.test(value)) return false;
  try {
    return BigInt(value) > BigInt(limit);
  } catch {
    return true;
  }
}
__name(contentLengthExceedsLimit, "contentLengthExceedsLimit");
var HEXTET = /^[0-9a-f]{1,4}$/;
var IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
function ipv6Groups(address) {
  const bare = address.trim().toLowerCase().split("%")[0];
  if (!bare.includes(":")) return null;
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const split = /* @__PURE__ */ __name((part) => part ? part.split(":") : [], "split");
  const head = split(halves[0]);
  const tail = halves.length === 2 ? split(halves[1]) : [];
  const last = halves.length === 2 ? tail : head;
  const dotted = last.length ? IPV4.exec(last[last.length - 1]) : null;
  const trailing = [];
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    last.pop();
    trailing.push(octets[0] << 8 | octets[1], octets[2] << 8 | octets[3]);
  }
  const written = head.length + tail.length + trailing.length;
  const missing = 8 - written;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...new Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!parts.every((part) => HEXTET.test(part))) return null;
  return [...parts.map((part) => parseInt(part, 16)), ...trailing];
}
__name(ipv6Groups, "ipv6Groups");
function quotaAddress(address) {
  const groups = ipv6Groups(address);
  if (!groups) return address;
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}
__name(quotaAddress, "quotaAddress");
async function readBodyWithinLimit(request, maxBytes) {
  if (request.method === "GET" || !request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total2 = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total2 += value.byteLength;
    if (total2 > maxBytes) {
      await reader.cancel().catch(() => {
      });
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total2);
  let offset = 0;
  for (const chunk2 of chunks) {
    bytes.set(chunk2, offset);
    offset += chunk2.byteLength;
  }
  return bytes;
}
__name(readBodyWithinLimit, "readBodyWithinLimit");
function readString(source, key) {
  const value = source?.[key];
  return typeof value === "string" ? value.trim() : "";
}
__name(readString, "readString");
function readNested(source, key) {
  const value = source?.[key];
  return isRecord(value) ? value : null;
}
__name(readNested, "readNested");
function readBoolean(source, key) {
  const value = source?.[key];
  return typeof value === "boolean" ? value : null;
}
__name(readBoolean, "readBoolean");
function base64Encode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
__name(base64Encode, "base64Encode");
function base64UrlEncode(value) {
  const bytes = typeof value === "string" ? encoder2.encode(value) : new Uint8Array(value);
  return base64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(base64UrlEncode, "base64UrlEncode");
function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
__name(base64ToBytes, "base64ToBytes");
function parseLimit(url) {
  const raw = Number(url.searchParams.get("limit") ?? DEFAULT_EVENT_LIMIT);
  if (!Number.isFinite(raw)) return DEFAULT_EVENT_LIMIT;
  return Math.max(1, Math.min(MAX_EVENT_LIMIT, Math.trunc(raw)));
}
__name(parseLimit, "parseLimit");
function evictExpiredCacheEntries(map, maxEntries) {
  if (map.size <= maxEntries) return;
  const now = Date.now();
  for (const [candidateKey, entry] of map) {
    if (entry.expiresAt <= now) map.delete(candidateKey);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}
__name(evictExpiredCacheEntries, "evictExpiredCacheEntries");
function parseSequenceCursor(after) {
  const match = /^seq:(\d+)$/i.exec(after.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
__name(parseSequenceCursor, "parseSequenceCursor");
function pageStartSql(table2) {
  return `(case when ? > (select coalesce(max(rowid), 0) from ${table2}) then 0 else ? end)`;
}
__name(pageStartSql, "pageStartSql");
async function readPageAfter(db, table2, sequence, page) {
  const [start, rows] = await db.batch([
    db.prepare(`select ${pageStartSql(table2)} as seq`).bind(sequence, sequence),
    page
  ]);
  return { rows: rows.results, after: `seq:${start.results[0].seq}` };
}
__name(readPageAfter, "readPageAfter");
function hasValidGitHubSignatureShape(signature) {
  return /^sha256=[0-9a-f]{64}$/i.test(signature);
}
__name(hasValidGitHubSignatureShape, "hasValidGitHubSignatureShape");
async function signGitHubWebhookBody(secret, body) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder2.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = typeof body === "string" ? encoder2.encode(body) : body;
  const digest = await crypto.subtle.sign("HMAC", key, data);
  return `sha256=${toHex(digest)}`;
}
__name(signGitHubWebhookBody, "signGitHubWebhookBody");
async function verifyGitHubSignature(secret, body, signature) {
  if (!secret.trim()) return false;
  if (!signature.startsWith("sha256=")) return false;
  const expected = await signGitHubWebhookBody(secret, body);
  return constantTimeEqual(expected, signature);
}
__name(verifyGitHubSignature, "verifyGitHubSignature");
async function runAfterResponse(ctx, task, failureKind = "background_task_failed") {
  const guarded = task().catch((error2) => {
    console.warn(JSON.stringify({
      kind: failureKind,
      error: error2 instanceof Error ? error2.message : String(error2)
    }));
  });
  if (ctx) {
    ctx.waitUntil(guarded);
    return;
  }
  await guarded;
}
__name(runAfterResponse, "runAfterResponse");
async function awaitAllBackgroundTasks(tasks, failureKind) {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected") {
      console.warn(JSON.stringify({
        kind: failureKind,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason)
      }));
    }
  }
}
__name(awaitAllBackgroundTasks, "awaitAllBackgroundTasks");

// ../../node_modules/jose/dist/webapi/lib/buffer_utils.js
var encoder3 = new TextEncoder();
var decoder = new TextDecoder();
var strictDecoder = new TextDecoder("utf-8", { fatal: true });
var UINT32_RANGE = 2 ** 32;
function concat(...buffers) {
  const size = buffers.reduce((acc, { length }) => acc + length, 0), buf = new Uint8Array(size);
  let i = 0;
  for (const buffer of buffers)
    buf.set(buffer, i), i += buffer.length;
  return buf;
}
__name(concat, "concat");
var NON_ASCII = /[^\x00-\x7f]/;
function encode(string) {
  if (typeof string == "string" && string.length >= 128) {
    if (NON_ASCII.test(string))
      throw new TypeError("non-ASCII string encountered in encode()");
    return encoder3.encode(string);
  }
  const bytes = new Uint8Array(string.length);
  for (let i = 0; i < string.length; i++) {
    const code = string.charCodeAt(i);
    if (code > 127)
      throw new TypeError("non-ASCII string encountered in encode()");
    bytes[i] = code;
  }
  return bytes;
}
__name(encode, "encode");
function decodeBase64(encoded, url = false) {
  if (Uint8Array.fromBase64)
    return Uint8Array.fromBase64(encoded, { alphabet: url ? "base64url" : "base64" });
  if (url) {
    if (encoded.includes("+") || encoded.includes("/"))
      throw new TypeError("Invalid base64url");
    encoded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  }
  const binary = atob(encoded), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return bytes;
}
__name(decodeBase64, "decodeBase64");

// ../../node_modules/jose/dist/webapi/util/errors.js
var JOSEError = class extends Error {
  static {
    __name(this, "JOSEError");
  }
  static code = "ERR_JOSE_GENERIC";
  code = "ERR_JOSE_GENERIC";
  constructor(message2, options) {
    super(message2, options), this.name = this.constructor.name, Error.captureStackTrace?.(this, this.constructor);
  }
};
var JWTClaimValidationFailed = class extends JOSEError {
  static {
    __name(this, "JWTClaimValidationFailed");
  }
  static code = "ERR_JWT_CLAIM_VALIDATION_FAILED";
  code = "ERR_JWT_CLAIM_VALIDATION_FAILED";
  claim;
  reason;
  payload;
  constructor(message2, payload, claim = "unspecified", reason = "unspecified") {
    super(message2, { cause: { claim, reason, payload } }), this.claim = claim, this.reason = reason, this.payload = payload;
  }
};
var JWTExpired = class extends JOSEError {
  static {
    __name(this, "JWTExpired");
  }
  static code = "ERR_JWT_EXPIRED";
  code = "ERR_JWT_EXPIRED";
  claim;
  reason;
  payload;
  constructor(message2, payload, claim = "unspecified", reason = "unspecified") {
    super(message2, { cause: { claim, reason, payload } }), this.claim = claim, this.reason = reason, this.payload = payload;
  }
};
var JOSEAlgNotAllowed = class extends JOSEError {
  static {
    __name(this, "JOSEAlgNotAllowed");
  }
  static code = "ERR_JOSE_ALG_NOT_ALLOWED";
  code = "ERR_JOSE_ALG_NOT_ALLOWED";
};
var JOSENotSupported = class extends JOSEError {
  static {
    __name(this, "JOSENotSupported");
  }
  static code = "ERR_JOSE_NOT_SUPPORTED";
  code = "ERR_JOSE_NOT_SUPPORTED";
};
var JWSInvalid = class extends JOSEError {
  static {
    __name(this, "JWSInvalid");
  }
  static code = "ERR_JWS_INVALID";
  code = "ERR_JWS_INVALID";
};
var JWTInvalid = class extends JOSEError {
  static {
    __name(this, "JWTInvalid");
  }
  static code = "ERR_JWT_INVALID";
  code = "ERR_JWT_INVALID";
};
var JWKSInvalid = class extends JOSEError {
  static {
    __name(this, "JWKSInvalid");
  }
  static code = "ERR_JWKS_INVALID";
  code = "ERR_JWKS_INVALID";
};
var JWKSNoMatchingKey = class extends JOSEError {
  static {
    __name(this, "JWKSNoMatchingKey");
  }
  static code = "ERR_JWKS_NO_MATCHING_KEY";
  code = "ERR_JWKS_NO_MATCHING_KEY";
  constructor(message2 = "no applicable key found in the JSON Web Key Set", options) {
    super(message2, options);
  }
};
var JWKSMultipleMatchingKeys = class extends JOSEError {
  static {
    __name(this, "JWKSMultipleMatchingKeys");
  }
  [Symbol.asyncIterator] = async function* () {
  };
  static code = "ERR_JWKS_MULTIPLE_MATCHING_KEYS";
  code = "ERR_JWKS_MULTIPLE_MATCHING_KEYS";
  constructor(message2 = "multiple matching keys found in the JSON Web Key Set", options) {
    super(message2, options);
  }
};
var JWKSTimeout = class extends JOSEError {
  static {
    __name(this, "JWKSTimeout");
  }
  static code = "ERR_JWKS_TIMEOUT";
  code = "ERR_JWKS_TIMEOUT";
  constructor(message2 = "request timed out", options) {
    super(message2, options);
  }
};
var JWSSignatureVerificationFailed = class extends JOSEError {
  static {
    __name(this, "JWSSignatureVerificationFailed");
  }
  static code = "ERR_JWS_SIGNATURE_VERIFICATION_FAILED";
  code = "ERR_JWS_SIGNATURE_VERIFICATION_FAILED";
  constructor(message2 = "signature verification failed", options) {
    super(message2, options);
  }
};

// ../../node_modules/jose/dist/webapi/util/base64url.js
var invalid = "The input to be decoded is not correctly encoded.";
function decode(input) {
  try {
    return decodeBase64(typeof input == "string" ? input : decoder.decode(input), true);
  } catch (cause) {
    throw new TypeError(invalid, { cause });
  }
}
__name(decode, "decode");

// ../../node_modules/jose/dist/webapi/lib/validate.js
function isObject(input) {
  if (typeof input != "object" || input === null || Object.prototype.toString.call(input) !== "[object Object]")
    return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}
__name(isObject, "isObject");
function isJwkSet(input) {
  return isObject(input) && Array.isArray(input.keys) && Array.from(input.keys).every(isObject);
}
__name(isJwkSet, "isJwkSet");
function isDisjoint(...headers) {
  const parameters = /* @__PURE__ */ new Set();
  for (const header of headers)
    if (header)
      for (const parameter of Object.keys(header)) {
        if (parameters.has(parameter))
          return false;
        parameters.add(parameter);
      }
  return true;
}
__name(isDisjoint, "isDisjoint");
function decodeBase64url(value, label, ErrorClass) {
  try {
    return decode(value);
  } catch (cause) {
    throw new ErrorClass(`Failed to base64url decode the ${label}`, { cause });
  }
}
__name(decodeBase64url, "decodeBase64url");
function encodeAsciiMember(value, label, ErrorClass) {
  try {
    return encode(value);
  } catch (cause) {
    throw new ErrorClass(`The ${label} is not a valid base64url string`, { cause });
  }
}
__name(encodeAsciiMember, "encodeAsciiMember");
function parseJoseHeader(encodedProtectedHeader, ErrorClass, message2) {
  let parsed;
  try {
    parsed = JSON.parse(strictDecoder.decode(decode(encodedProtectedHeader)));
  } catch (cause) {
    throw new ErrorClass(message2, { cause });
  }
  if (!isObject(parsed))
    throw new ErrorClass(message2);
  return parsed;
}
__name(parseJoseHeader, "parseJoseHeader");
var JWS_RECOGNIZED = { __proto__: null, b64: true };
function validateAlgorithms(option, algorithms) {
  if (algorithms !== void 0 && (!Array.isArray(algorithms) || algorithms.some((s) => typeof s != "string")))
    throw new TypeError(`"${option}" option must be an array of strings`);
  return algorithms === void 0 ? void 0 : new Set(algorithms);
}
__name(validateAlgorithms, "validateAlgorithms");
function validateCrit(Err, recognizedDefault, recognizedOption, protectedHeader, joseHeader) {
  if (joseHeader.crit !== void 0 && protectedHeader?.crit === void 0)
    throw new Err('"crit" (Critical) Header Parameter MUST be integrity protected');
  if (!protectedHeader || protectedHeader.crit === void 0)
    return [];
  if (!Array.isArray(protectedHeader.crit) || protectedHeader.crit.length === 0 || protectedHeader.crit.some((input) => typeof input != "string" || input.length === 0))
    throw new Err('"crit" (Critical) Header Parameter MUST be an array of non-empty strings when present');
  const recognized = recognizedOption === void 0 ? recognizedDefault : { __proto__: null, ...recognizedOption, ...recognizedDefault };
  for (const parameter of protectedHeader.crit) {
    if (!(parameter in recognized))
      throw new JOSENotSupported(`Extension Header Parameter "${parameter}" is not recognized`);
    if (!Object.hasOwn(joseHeader, parameter) || joseHeader[parameter] === void 0)
      throw new Err(`Extension Header Parameter "${parameter}" is missing`);
    if (recognized[parameter] && (!Object.hasOwn(protectedHeader, parameter) || protectedHeader[parameter] === void 0))
      throw new Err(`Extension Header Parameter "${parameter}" MUST be integrity protected`);
  }
  return protectedHeader.crit;
}
__name(validateCrit, "validateCrit");
function validateB64(protectedHeader, extensions) {
  if (extensions.includes("b64")) {
    const b64 = protectedHeader.b64;
    if (typeof b64 != "boolean")
      throw new JWSInvalid('The "b64" (base64url-encode payload) Header Parameter must be a boolean');
    return b64;
  }
  return true;
}
__name(validateB64, "validateB64");

// ../../node_modules/jose/dist/webapi/lib/key.js
var tag = /* @__PURE__ */ __name((key) => key[Symbol.toStringTag], "tag");
var jwkMatchesOp = /* @__PURE__ */ __name((entry, key, usage) => {
  const { alg } = entry;
  if (key.use !== void 0) {
    const expected = usage === "sign" || usage === "verify" ? "sig" : "enc";
    if (key.use !== expected)
      throw new TypeError(`Invalid key for this operation, its "use" must be "${expected}" when present`);
  }
  if (key.kty === "AKP" && key.alg === void 0)
    throw new TypeError('missing "alg" (Algorithm) Parameter value');
  if (key.alg !== void 0 && key.alg !== alg)
    throw new TypeError(`Invalid key for this operation, its "alg" must be "${alg}" when present`);
  if (Array.isArray(key.key_ops)) {
    const expectedKeyOp = usage === "encrypt" || usage === "decrypt" ? entry.ops?.[usage === "encrypt" ? 0 : 1] : usage;
    if (expectedKeyOp && !key.key_ops.includes(expectedKeyOp))
      throw new TypeError(`Invalid key for this operation, its "key_ops" must include "${expectedKeyOp}" when present`);
  }
}, "jwkMatchesOp");
async function prepareKey(entry, key, usage) {
  const { alg, secret } = entry, requiresPrivateKey = usage === "decrypt" || usage === "sign";
  if (secret && key instanceof Uint8Array)
    return key;
  let normalized, keyObject;
  if (isObject(key)) {
    if (normalized = normalizeJwk(key), typeof normalized.kty != "string")
      throw invalidKeyType(alg, key, secret);
    if (!(secret ? normalized.kty === "oct" && typeof normalized.k == "string" : normalized.kty !== "oct" && (requiresPrivateKey ? normalized.kty === "AKP" && typeof normalized.priv == "string" || typeof normalized.d == "string" : normalized.d === void 0 && normalized.priv === void 0)))
      throw new TypeError(secret ? 'JSON Web Key for symmetric algorithms must have JWK "kty" (Key Type) equal to "oct" and the JWK "k" (Key Value) present' : `JSON Web Key for this operation must be a ${requiresPrivateKey ? "private" : "public"} JWK`);
    if (jwkMatchesOp(entry, normalized, usage), normalized.kty === "oct")
      return decode(normalized.k);
    if (!Object.isFrozen(key)) {
      const { key_ops } = key;
      Array.isArray(key_ops) && Object.freeze(key_ops), Object.freeze(key);
    }
  } else {
    if (!isKeyLike(key))
      throw invalidKeyType(alg, key, secret);
    const expectedType = secret ? "secret" : requiresPrivateKey ? "private" : "public";
    if (key.type !== expectedType && (secret || ["secret", "public", "private"].includes(key.type)))
      throw new TypeError(`${tag(key)} instances must be of type "${expectedType}" for the ${alg} algorithm`);
    if (isCryptoKey(key))
      return key;
    if (keyObject = key, keyObject.type === "secret")
      return keyObject.export();
  }
  cache ||= /* @__PURE__ */ new WeakMap();
  const cacheKey = key;
  let cached = cache.get(cacheKey);
  if (cached?.[alg])
    return cached[alg];
  if (cached || cache.set(cacheKey, cached = {}), keyObject && typeof keyObject.toCryptoKey == "function") {
    const isPublic = keyObject.type === "public", crv = nist[keyObject.asymmetricKeyDetails?.namedCurve], params = entry.resolve?.({ crv, asymmetricKeyType: keyObject.asymmetricKeyType }) ?? entry.subtle;
    return cached[alg] = keyObject.toCryptoKey(params, isPublic, entry.usages[isPublic ? 0 : 1]);
  }
  return normalized ??= keyObject.export({ format: "jwk" }), normalized.alg = alg, cached[alg] = await jwkToKey(entry, normalized);
}
__name(prepareKey, "prepareKey");
var cache;
var nist = {
  __proto__: null,
  prime256v1: "P-256",
  secp384r1: "P-384",
  secp521r1: "P-521"
};
var isCryptoKey = /* @__PURE__ */ __name((key) => {
  if (key?.[Symbol.toStringTag] === "CryptoKey")
    return true;
  try {
    return key instanceof CryptoKey;
  } catch {
    return false;
  }
}, "isCryptoKey");
var isKeyObject = /* @__PURE__ */ __name((key) => key?.[Symbol.toStringTag] === "KeyObject", "isKeyObject");
var isKeyLike = /* @__PURE__ */ __name((key) => isCryptoKey(key) || isKeyObject(key), "isKeyLike");
function message(msg, actual, ...types) {
  if (types.length > 2) {
    const last = types.pop();
    msg += `one of type ${types.join(", ")}, or ${last}.`;
  } else types.length === 2 ? msg += `one of type ${types[0]} or ${types[1]}.` : msg += `of type ${types[0]}.`;
  return actual == null ? msg += ` Received ${actual}` : typeof actual == "function" && actual.name ? msg += ` Received function ${actual.name}` : typeof actual == "object" && actual != null && actual.constructor?.name && (msg += ` Received an instance of ${actual.constructor.name}`), msg;
}
__name(message, "message");
function invalidKeyType(alg, actual, secret) {
  const types = ["CryptoKey", "KeyObject", "JSON Web Key"];
  return secret && types.push("Uint8Array"), new TypeError(message(`Key for the ${alg} algorithm must be `, actual, ...types));
}
__name(invalidKeyType, "invalidKeyType");
var unusable = /* @__PURE__ */ __name((name, prop = "algorithm.name") => new TypeError(`CryptoKey does not support this operation, its ${prop} must be ${name}`), "unusable");
function checkUsage(key, usage) {
  if (usage && !key.usages.includes(usage))
    throw new TypeError(`CryptoKey does not support this operation, its usages must include ${usage}.`);
}
__name(checkUsage, "checkUsage");
function checkModulusLength(alg, key) {
  const { modulusLength } = key.algorithm;
  if (typeof modulusLength != "number" || modulusLength < 2048)
    throw new TypeError(`${alg} requires key modulusLength to be 2048 bits or larger`);
}
__name(checkModulusLength, "checkModulusLength");
function checkCryptoKey(key, expected, usage) {
  const algorithm = key.algorithm;
  if (algorithm.name !== expected.name)
    throw unusable(expected.name);
  if (expected.hash && algorithm.hash?.name !== expected.hash)
    throw unusable(expected.hash, "algorithm.hash");
  if (expected.namedCurve && algorithm.namedCurve !== expected.namedCurve)
    throw unusable(expected.namedCurve, "algorithm.namedCurve");
  if (expected.length !== void 0 && algorithm.length !== expected.length)
    throw unusable(expected.length, "algorithm.length");
  checkUsage(key, usage);
}
__name(checkCryptoKey, "checkCryptoKey");
function snapshotJwk(jwk) {
  return { __proto__: null, ...jwk };
}
__name(snapshotJwk, "snapshotJwk");
function normalizeJwk(jwk) {
  const normalized = snapshotJwk(jwk);
  if (normalized.ext !== void 0 && typeof normalized.ext != "boolean")
    throw new TypeError('"ext" (Extractable) Parameter must be a boolean');
  if (normalized.key_ops !== void 0) {
    const value = normalized.key_ops, keyOps = Array.isArray(value) ? [...value] : void 0;
    if (!keyOps || keyOps.some((operation) => typeof operation != "string") || new Set(keyOps).size !== keyOps.length)
      throw new TypeError('"key_ops" (Key Operations) Parameter must be an array of unique strings');
    normalized.key_ops = keyOps;
  }
  return normalized;
}
__name(normalizeJwk, "normalizeJwk");
async function jwkToKey(entry, jwk, extractable) {
  if (!entry.kty.includes(jwk.kty))
    throw new JOSENotSupported('Invalid or unsupported JWK "alg" (Algorithm) Parameter value');
  const algorithm = entry.resolve?.({ kty: jwk.kty, crv: jwk.crv }) ?? entry.subtle, isPrivate = !!(jwk.d || jwk.priv), keyData = { ...jwk, ext: extractable ?? jwk.ext };
  return keyData.kty !== "AKP" && delete keyData.alg, delete keyData.use, crypto.subtle.importKey("jwk", keyData, algorithm, keyData.ext ?? !isPrivate, jwk.key_ops ?? entry.usages[isPrivate ? 1 : 0]);
}
__name(jwkToKey, "jwkToKey");
async function rawKey(key, expected, usage, extractable = false) {
  return key instanceof Uint8Array && (key = await crypto.subtle.importKey("raw", key, expected, extractable, [usage])), checkCryptoKey(key, expected, usage), key;
}
__name(rawKey, "rawKey");

// ../../node_modules/jose/dist/webapi/lib/key_descriptor.js
function table(entries) {
  const out = { __proto__: null };
  for (const alg in entries)
    out[alg] = { ...entries[alg], alg };
  return out;
}
__name(table, "table");

// ../../node_modules/jose/dist/webapi/lib/jws_algorithms.js
var sig = [["verify"], ["sign"]];
function hmac(bits) {
  const subtle = { name: "HMAC", hash: `SHA-${bits}` };
  return { kty: ["oct"], secret: true, subtle, signing: subtle, usages: sig };
}
__name(hmac, "hmac");
function rsa(bits, saltLength) {
  const subtle = { name: saltLength ? "RSA-PSS" : "RSASSA-PKCS1-v1_5", hash: `SHA-${bits}` };
  return {
    kty: ["RSA"],
    subtle,
    signing: saltLength ? { ...subtle, saltLength } : subtle,
    usages: sig,
    minRsaBits: 2048
  };
}
__name(rsa, "rsa");
function ecdsa(crv, bits) {
  return {
    kty: ["EC"],
    crv,
    rawKeyFormats: ["raw"],
    subtle: { name: "ECDSA", namedCurve: crv },
    signing: { name: "ECDSA", hash: `SHA-${bits}` },
    usages: sig
  };
}
__name(ecdsa, "ecdsa");
function eddsa() {
  const subtle = { name: "Ed25519" };
  return {
    kty: ["OKP"],
    crv: "Ed25519",
    rawKeyFormats: ["raw"],
    subtle,
    signing: subtle,
    usages: sig
  };
}
__name(eddsa, "eddsa");
function mldsa(parameterSet) {
  const subtle = { name: `ML-DSA-${parameterSet}` };
  return {
    kty: ["AKP"],
    rawKeyFormats: ["raw-public", "raw-seed"],
    subtle,
    signing: subtle,
    usages: sig
  };
}
__name(mldsa, "mldsa");
var JWS = table({
  HS256: hmac(256),
  HS384: hmac(384),
  HS512: hmac(512),
  RS256: rsa(256),
  RS384: rsa(384),
  RS512: rsa(512),
  PS256: rsa(256, 32),
  PS384: rsa(384, 48),
  PS512: rsa(512, 64),
  ES256: ecdsa("P-256", 256),
  ES384: ecdsa("P-384", 384),
  ES512: ecdsa("P-521", 512),
  EdDSA: eddsa(),
  Ed25519: eddsa(),
  "ML-DSA-44": mldsa(44),
  "ML-DSA-65": mldsa(65),
  "ML-DSA-87": mldsa(87)
});
function jwsAlgorithm(alg) {
  const entry = typeof alg == "string" ? JWS[alg] : void 0;
  if (!entry)
    throw new JOSENotSupported(`alg ${alg} is not supported either by JOSE or your javascript runtime`);
  return entry;
}
__name(jwsAlgorithm, "jwsAlgorithm");

// ../../node_modules/jose/dist/webapi/lib/jws_verify.js
function prepareVerify(options) {
  return [options && validateAlgorithms("algorithms", options.algorithms), options?.crit];
}
__name(prepareVerify, "prepareVerify");
function parseProtectedHeader(encodedProtectedHeader) {
  return encodedProtectedHeader === void 0 ? {} : parseJoseHeader(encodedProtectedHeader, JWSInvalid, "JWS Protected Header is invalid");
}
__name(parseProtectedHeader, "parseProtectedHeader");
function encodeCompactUnencodedPayload(payload) {
  try {
    return encode(payload);
  } catch (cause) {
    throw new JWSInvalid("JWS Compact Serialization payload must use only ASCII characters", {
      cause
    });
  }
}
__name(encodeCompactUnencodedPayload, "encodeCompactUnencodedPayload");
async function verifySignature(jws, shared, key, encodeUnencodedPayload, parsedProtected) {
  const { protected: encodedProtectedHeader, header, payload: inputPayload } = jws, protectedHeader = parsedProtected ?? parseProtectedHeader(encodedProtectedHeader);
  if (!isDisjoint(protectedHeader, header))
    throw new JWSInvalid("JWS Protected and JWS Unprotected Header Parameter names must be disjoint");
  const joseHeader = { ...protectedHeader, ...header }, b64 = validateB64(protectedHeader, validateCrit(JWSInvalid, JWS_RECOGNIZED, shared[1], protectedHeader, joseHeader)), { alg } = joseHeader;
  if (typeof alg != "string" || !alg)
    throw new JWSInvalid('JWS "alg" (Algorithm) Header Parameter missing or invalid');
  if (shared[0] && !shared[0].has(alg))
    throw new JOSEAlgNotAllowed('"alg" (Algorithm) Header Parameter value not allowed');
  if (b64) {
    if (typeof inputPayload != "string")
      throw new JWSInvalid("JWS Payload must be a string");
  } else if (typeof inputPayload != "string" && !(inputPayload instanceof Uint8Array))
    throw new JWSInvalid("JWS Payload must be a string or an Uint8Array instance");
  const signingPayload = b64 || typeof inputPayload != "string" ? inputPayload : encodeUnencodedPayload(inputPayload);
  let resolvedKey = false;
  typeof key == "function" && (key = await key(structuredClone(protectedHeader), structuredClone(jws)), resolvedKey = true);
  const entry = jwsAlgorithm(alg), signingInput = concat(encodedProtectedHeader !== void 0 ? encode(encodedProtectedHeader) : new Uint8Array(), encode("."), typeof signingPayload == "string" ? shared[2] ??= encodeAsciiMember(signingPayload, "payload", JWSInvalid) : signingPayload), signature = decodeBase64url(jws.signature, "signature", JWSInvalid), verificationKey = await prepareKey(entry, key, "verify"), cryptoKey = await rawKey(verificationKey, entry.subtle, "verify");
  entry.minRsaBits && checkModulusLength(entry.alg, cryptoKey);
  let verified = false;
  try {
    verified = await crypto.subtle.verify(entry.signing, cryptoKey, signature, signingInput);
  } catch (cause) {
    throw new JWSSignatureVerificationFailed(void 0, { cause });
  }
  if (!verified)
    throw new JWSSignatureVerificationFailed();
  const result = { payload: typeof signingPayload == "string" ? decodeBase64url(signingPayload, "payload", JWSInvalid) : signingPayload };
  return encodedProtectedHeader !== void 0 && (result.protectedHeader = protectedHeader), header !== void 0 && (result.unprotectedHeader = header), resolvedKey ? [{ ...result, key: verificationKey }, b64] : [result, b64];
}
__name(verifySignature, "verifySignature");
async function verifyCompact(jws, shared, key) {
  if (jws instanceof Uint8Array && (jws = decoder.decode(jws)), typeof jws != "string")
    throw new JWSInvalid("Compact JWS must be a string or Uint8Array");
  const { 0: protectedHeader, 1: payload, 2: signature, length } = jws.split(".");
  if (length !== 3)
    throw new JWSInvalid("Invalid Compact JWS");
  return verifySignature({ payload, protected: protectedHeader, signature }, shared, key, encodeCompactUnencodedPayload);
}
__name(verifyCompact, "verifyCompact");

// ../../node_modules/jose/dist/webapi/lib/jwt_claims_set.js
var epoch = /* @__PURE__ */ __name((date) => Math.floor(date.getTime() / 1e3), "epoch");
var multipliers = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
  y: 31557600
};
var REGEX = /^(\+|\-)? ?(\d+|\d+\.\d+) ?(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)(?: (ago|from now))?$/i;
var checkFailed = "check_failed";
function invalidDuration() {
  throw new TypeError("Invalid time period format");
}
__name(invalidDuration, "invalidDuration");
function secs(str) {
  typeof str != "string" && invalidDuration();
  const matched = REGEX.exec(str);
  (!matched || matched[4] && matched[1]) && invalidDuration();
  const value = parseFloat(matched[2]), durationSeconds = Math.round(value * multipliers[matched[3][0].toLowerCase()]);
  return Number.isFinite(durationSeconds) || invalidDuration(), matched[1] === "-" || matched[4]?.toLowerCase() === "ago" ? -durationSeconds : durationSeconds;
}
__name(secs, "secs");
function validateInput(label, input) {
  if (!Number.isFinite(input))
    throw new TypeError(`Invalid ${label} input`);
  return input;
}
__name(validateInput, "validateInput");
var normalizeTyp = /* @__PURE__ */ __name((value) => {
  const normalized = value.toLowerCase();
  return value.includes("/") ? normalized : `application/${normalized}`;
}, "normalizeTyp");
var checkAudiencePresence = /* @__PURE__ */ __name((audPayload, audOption) => {
  if (typeof audOption == "string")
    audOption = [audOption];
  else if (!Array.isArray(audOption))
    return false;
  return typeof audPayload == "string" ? audOption.includes(audPayload) : Array.isArray(audPayload) ? audOption.some((aud) => typeof aud == "string" && audPayload.includes(aud)) : false;
}, "checkAudiencePresence");
function validateNumericDate(claimsSet, claim, required = false) {
  const value = claimsSet[claim];
  if (!(value === void 0 && !required)) {
    if (typeof value != "number")
      throw new JWTClaimValidationFailed(`"${claim}" claim must be a number`, claimsSet, claim, "invalid");
    return value;
  }
}
__name(validateNumericDate, "validateNumericDate");
function unexpectedClaim(claimsSet, claim) {
  throw new JWTClaimValidationFailed(`unexpected "${claim}" claim value`, claimsSet, claim, checkFailed);
}
__name(unexpectedClaim, "unexpectedClaim");
function validateClaimsSet(protectedHeader, claimsSetBytes, options = {}) {
  let claimsSet;
  try {
    claimsSet = JSON.parse(strictDecoder.decode(claimsSetBytes));
  } catch (cause) {
    throw new JWTInvalid("JWT Claims Set must be a top-level JSON object", { cause });
  }
  if (!isObject(claimsSet))
    throw new JWTInvalid("JWT Claims Set must be a top-level JSON object");
  const { typ } = options;
  if (typ !== void 0 && (typeof protectedHeader.typ != "string" || normalizeTyp(protectedHeader.typ) !== normalizeTyp(typ)))
    throw new JWTClaimValidationFailed('unexpected "typ" JWT header value', claimsSet, "typ", checkFailed);
  const { requiredClaims = [], issuer, subject, audience, maxTokenAge } = options, presenceCheck = [...requiredClaims];
  maxTokenAge !== void 0 && presenceCheck.push("iat"), audience !== void 0 && presenceCheck.push("aud"), subject !== void 0 && presenceCheck.push("sub"), issuer !== void 0 && presenceCheck.push("iss");
  for (const claim of new Set(presenceCheck.reverse()))
    if (!Object.hasOwn(claimsSet, claim))
      throw new JWTClaimValidationFailed(`missing required "${claim}" claim`, claimsSet, claim, "missing");
  issuer !== void 0 && !(Array.isArray(issuer) ? issuer : [issuer]).includes(claimsSet.iss) && unexpectedClaim(claimsSet, "iss"), subject !== void 0 && claimsSet.sub !== subject && unexpectedClaim(claimsSet, "sub"), audience !== void 0 && !checkAudiencePresence(claimsSet.aud, audience) && unexpectedClaim(claimsSet, "aud");
  const { clockTolerance } = options;
  let tolerance = 0;
  if (typeof clockTolerance == "string")
    tolerance = secs(clockTolerance);
  else if (clockTolerance !== void 0) {
    if (typeof clockTolerance != "number")
      throw new TypeError("Invalid clockTolerance option type");
    tolerance = clockTolerance;
  }
  if (validateInput("clockTolerance option", tolerance), tolerance < 0)
    throw new TypeError("Invalid clockTolerance option input");
  const { currentDate } = options, now = validateInput("currentDate option", epoch(currentDate === void 0 ? /* @__PURE__ */ new Date() : currentDate)), iat = validateNumericDate(claimsSet, "iat", maxTokenAge !== void 0), nbf = validateNumericDate(claimsSet, "nbf");
  if (nbf !== void 0 && nbf > now + tolerance)
    throw new JWTClaimValidationFailed('"nbf" claim timestamp check failed', claimsSet, "nbf", checkFailed);
  const exp = validateNumericDate(claimsSet, "exp");
  if (exp !== void 0 && exp <= now - tolerance)
    throw new JWTExpired('"exp" claim timestamp check failed', claimsSet, "exp", checkFailed);
  if (maxTokenAge !== void 0) {
    const age = now - iat, max = validateInput("maxTokenAge option", typeof maxTokenAge == "number" ? maxTokenAge : secs(maxTokenAge));
    if (max < 0)
      throw new TypeError("Invalid maxTokenAge option input");
    if (age - tolerance > max)
      throw new JWTExpired('"iat" claim timestamp check failed (too far in the past)', claimsSet, "iat", checkFailed);
    if (age < -tolerance)
      throw new JWTClaimValidationFailed('"iat" claim timestamp check failed (it should be in the past)', claimsSet, "iat", checkFailed);
  }
  return claimsSet;
}
__name(validateClaimsSet, "validateClaimsSet");

// ../../node_modules/jose/dist/webapi/jwt/verify.js
async function jwtVerify(jwt, key, options) {
  const [verified, b64] = await verifyCompact(jwt, prepareVerify(options), key);
  if (!b64)
    throw new JWTInvalid("JWTs MUST NOT use unencoded payload");
  const payload = validateClaimsSet(verified.protectedHeader, verified.payload, options);
  return { ...verified, payload };
}
__name(jwtVerify, "jwtVerify");

// ../../node_modules/jose/dist/webapi/jwks/local.js
function isUsableJWK(jwk, entry, alg, kid) {
  const { kty, key_ops: keyOps, ext, kid: jwkKid, alg: jwkAlg, use, crv } = jwk;
  return (ext === void 0 || typeof ext == "boolean") && (keyOps === void 0 || Array.isArray(keyOps) && keyOps.every((operation, index) => typeof operation == "string" && keyOps.indexOf(operation) === index) && keyOps.includes("verify")) && entry.kty.includes(kty) && (kid === void 0 || typeof kid == "string" && kid === jwkKid) && (jwkAlg === void 0 ? kty !== "AKP" : alg === jwkAlg) && (use === void 0 || use === "sig") && (!entry.crv || crv === entry.crv);
}
__name(isUsableJWK, "isUsableJWK");
async function importWithAlgCache(cache2, jwk, entry) {
  const cached = cache2.get(jwk) || cache2.set(jwk, {}).get(jwk), { alg } = entry;
  if (cached[alg] === void 0) {
    const pending = jwkToKey(entry, jwk, true).then((key) => {
      if (key.type !== "public")
        throw new JWKSInvalid("JSON Web Key Set members must be public keys");
      return cached[alg] = key, key;
    }).catch((error2) => {
      throw cached[alg] === pending && delete cached[alg], error2;
    });
    cached[alg] = pending;
  }
  return cached[alg];
}
__name(importWithAlgCache, "importWithAlgCache");
function createLocalJWKSet(jwks) {
  let snapshot;
  try {
    snapshot = structuredClone(jwks);
  } catch (cause) {
    throw new JWKSInvalid("JSON Web Key Set malformed", { cause });
  }
  if (!isJwkSet(snapshot))
    throw new JWKSInvalid("JSON Web Key Set malformed");
  const metadata = snapshot.keys.map((jwk) => {
    const normalized = snapshotJwk(jwk);
    return Array.isArray(normalized.key_ops) && (normalized.key_ops = [...normalized.key_ops]), normalized;
  }), cached = /* @__PURE__ */ new WeakMap();
  return Object.defineProperty(async (protectedHeader, token) => {
    const { alg, kid } = { ...protectedHeader, ...token?.header }, entry = typeof alg == "string" ? JWS[alg] : void 0;
    if (!entry || entry.secret)
      throw new JOSENotSupported('Unsupported "alg" value for a JSON Web Key Set');
    const candidates = snapshot.keys.filter((_, index) => isUsableJWK(metadata[index], entry, alg, kid)), { 0: jwk, length } = candidates;
    if (!length)
      throw new JWKSNoMatchingKey();
    if (length !== 1) {
      const error2 = new JWKSMultipleMatchingKeys();
      throw error2[Symbol.asyncIterator] = async function* () {
        for (const jwk2 of candidates)
          try {
            yield await importWithAlgCache(cached, jwk2, entry);
          } catch {
          }
      }, error2;
    }
    return importWithAlgCache(cached, jwk, entry);
  }, "jwks", {
    value: /* @__PURE__ */ __name(() => structuredClone(snapshot), "value")
  });
}
__name(createLocalJWKSet, "createLocalJWKSet");

// ../../node_modules/jose/dist/webapi/jwks/remote.js
function isCloudflareWorkers() {
  return typeof WebSocketPair < "u" || typeof navigator < "u" && true || typeof EdgeRuntime < "u" && EdgeRuntime === "vercel";
}
__name(isCloudflareWorkers, "isCloudflareWorkers");
var USER_AGENT;
(typeof navigator > "u" || !"Cloudflare-Workers"?.startsWith?.("Mozilla/5.0 ")) && (USER_AGENT = "jose/v6.3.1");
var customFetch = /* @__PURE__ */ Symbol();
async function fetchJwks(url, headers, signal, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "GET",
    signal,
    redirect: "manual",
    headers
  }).catch((err) => {
    throw err.name === "TimeoutError" ? new JWKSTimeout(void 0, { cause: err }) : err;
  });
  if (response.status !== 200)
    throw new JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response");
  try {
    return await response.json();
  } catch (cause) {
    throw signal.aborted ? new JWKSTimeout(void 0, { cause }) : new JOSEError("Failed to parse the JSON Web Key Set HTTP response as JSON", { cause });
  }
}
__name(fetchJwks, "fetchJwks");
var jwksCache = /* @__PURE__ */ Symbol();
function isFreshFor(timestamp, duration) {
  return Number.isFinite(timestamp) && Date.now() < timestamp + duration;
}
__name(isFreshFor, "isFreshFor");
function validateDuration(value, fallback, option) {
  if (Number.isNaN(value))
    throw new TypeError(`"${option}" option must not be NaN`);
  if (typeof value == "number" && value < 0)
    throw new TypeError(`"${option}" option must not be negative`);
  return typeof value == "number" ? value : fallback;
}
__name(validateDuration, "validateDuration");
function createRemoteJWKSet(url, options) {
  if (!(url instanceof URL))
    throw new TypeError("url must be an instance of URL");
  const href = new URL(url.href).href, opts = options ?? {}, timeoutOption = opts.timeoutDuration;
  if (typeof timeoutOption == "number" && (!Number.isInteger(timeoutOption) || timeoutOption < 0))
    throw new TypeError('"timeoutDuration" option must be a non-negative integer');
  const timeoutDuration = typeof timeoutOption == "number" ? timeoutOption : 5e3, cooldownDuration = validateDuration(opts.cooldownDuration, 3e4, "cooldownDuration"), cacheMaxAge = validateDuration(opts.cacheMaxAge, 6e5, "cacheMaxAge"), headers = new Headers(opts.headers);
  USER_AGENT && !headers.has("User-Agent") && headers.set("User-Agent", USER_AGENT), headers.has("accept") || headers.set("accept", "application/json, application/jwk-set+json");
  const fetchImpl = opts[customFetch], cache2 = opts[jwksCache];
  let jwksTimestamp, pendingFetch, reloadSequence = 0, appliedSequence = 0, local;
  if (cache2 && typeof cache2 == "object") {
    const { uat, jwks } = cache2;
    isFreshFor(uat, cacheMaxAge) && isJwkSet(jwks) && (jwksTimestamp = uat, local = createLocalJWKSet(jwks));
  }
  const reload = /* @__PURE__ */ __name(async () => {
    if (pendingFetch && isCloudflareWorkers() && (pendingFetch = void 0), !pendingFetch) {
      const sequence = ++reloadSequence, current = pendingFetch = fetchJwks(href, headers, AbortSignal.timeout(timeoutDuration), fetchImpl).then((json3) => {
        const next = createLocalJWKSet(json3);
        if (sequence <= appliedSequence)
          return;
        local = next;
        const updatedAt = Date.now();
        cache2 && (cache2.uat = updatedAt, cache2.jwks = json3), jwksTimestamp = updatedAt, appliedSequence = sequence;
      }).finally(() => {
        pendingFetch === current && (pendingFetch = void 0);
      });
    }
    await pendingFetch;
  }, "reload");
  return Object.defineProperties(async (protectedHeader, token) => {
    (!local || !isFreshFor(jwksTimestamp, cacheMaxAge)) && await reload();
    try {
      return await local(protectedHeader, token);
    } catch (err) {
      if (err instanceof JWKSNoMatchingKey && !isFreshFor(jwksTimestamp, cooldownDuration))
        return await reload(), local(protectedHeader, token);
      throw err;
    }
  }, {
    coolingDown: {
      get: /* @__PURE__ */ __name(() => isFreshFor(jwksTimestamp, cooldownDuration), "get"),
      enumerable: true
    },
    fresh: {
      get: /* @__PURE__ */ __name(() => isFreshFor(jwksTimestamp, cacheMaxAge), "get"),
      enumerable: true
    },
    reload: {
      value: reload,
      enumerable: true
    },
    reloading: {
      get: /* @__PURE__ */ __name(() => !!pendingFetch, "get"),
      enumerable: true
    },
    jwks: {
      value: /* @__PURE__ */ __name(() => local?.jwks(), "value"),
      enumerable: true
    }
  });
}
__name(createRemoteJWKSet, "createRemoteJWKSet");

// ../../node_modules/jose/dist/webapi/util/decode_jwt.js
function decodeJwt(jwt) {
  if (typeof jwt != "string")
    throw new JWTInvalid("JWTs must use Compact JWS serialization, JWT must be a string");
  const { 1: encodedPayload, length } = jwt.split(".");
  if (length === 5)
    throw new JWTInvalid("Only JWTs using Compact JWS serialization can be decoded");
  if (length !== 3)
    throw new JWTInvalid("Invalid JWT");
  if (!encodedPayload)
    throw new JWTInvalid("JWTs must contain a payload");
  let claimsSetBytes;
  try {
    claimsSetBytes = decode(encodedPayload);
  } catch (cause) {
    throw new JWTInvalid("Failed to base64url decode the payload", { cause });
  }
  let claimsSet;
  try {
    claimsSet = JSON.parse(strictDecoder.decode(claimsSetBytes));
  } catch (cause) {
    throw new JWTInvalid("Failed to parse the decoded payload as JSON", { cause });
  }
  if (!isObject(claimsSet))
    throw new JWTInvalid("Invalid JWT Claims Set");
  return claimsSet;
}
__name(decodeJwt, "decodeJwt");

// src/auth.ts
var LINEAR_AUTH_CACHE_TTL_MS = 5 * 6e4;
var MAX_LINEAR_AUTH_CACHE_ENTRIES = 1e3;
var ACCOUNT_TOKEN_HEADER = "x-ade-account-token";
var linearOrganizationByTokenHash = /* @__PURE__ */ new Map();
var remoteJwksByUrl = /* @__PURE__ */ new Map();
function readBearerToken(request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? "";
}
__name(readBearerToken, "readBearerToken");
function readAuthorizationHeader(request) {
  return request.headers.get("authorization")?.trim() ?? "";
}
__name(readAuthorizationHeader, "readAuthorizationHeader");
function getRemoteJwks(rawUrl) {
  const url = new URL(rawUrl);
  const cacheKey = url.toString();
  const cached = remoteJwksByUrl.get(cacheKey);
  if (cached) return cached;
  const jwks = createRemoteJWKSet(url);
  remoteJwksByUrl.set(cacheKey, jwks);
  return jwks;
}
__name(getRemoteJwks, "getRemoteJwks");
function audienceIncludes(audience, expected) {
  return typeof audience === "string" ? audience === expected : Array.isArray(audience) && audience.includes(expected);
}
__name(audienceIncludes, "audienceIncludes");
function isAllowedAccountToken(payload, oauthClientIds) {
  const clientId = typeof payload.client_id === "string" ? String(payload.client_id) : null;
  if (payload.aud === void 0 && clientId === null && typeof payload.sid === "string" && payload.sid) return true;
  return oauthClientIds.some((id2) => audienceIncludes(payload.aud, id2) || payload.azp === id2 || clientId === id2);
}
__name(isAllowedAccountToken, "isAllowedAccountToken");
function readClerkAccountTokenConfigs(env) {
  const primary = {
    issuer: env.CLERK_ISSUER?.trim() ?? "",
    jwksUrl: env.CLERK_JWKS_URL?.trim() ?? "",
    oauthClientId: env.CLERK_OAUTH_CLIENT_ID?.trim() ?? ""
  };
  if (!primary.issuer || !primary.jwksUrl || !primary.oauthClientId) {
    throw new Error("Clerk authentication is not configured");
  }
  const extraClientIds = (env.CLERK_EXTRA_OAUTH_CLIENT_IDS ?? "").split(",").map((id2) => id2.trim()).filter(Boolean);
  if (extraClientIds.length > 0) primary.extraClientIds = extraClientIds;
  const secondary = {
    issuer: env.CLERK_SECONDARY_ISSUER?.trim() ?? "",
    jwksUrl: env.CLERK_SECONDARY_JWKS_URL?.trim() ?? "",
    oauthClientId: env.CLERK_SECONDARY_OAUTH_CLIENT_ID?.trim() ?? ""
  };
  const hasSecondaryValue = Boolean(secondary.issuer || secondary.jwksUrl || secondary.oauthClientId);
  if (hasSecondaryValue && (!secondary.issuer || !secondary.jwksUrl || !secondary.oauthClientId)) {
    throw new Error("Secondary Clerk authentication is only partially configured");
  }
  return hasSecondaryValue ? [primary, secondary] : [primary];
}
__name(readClerkAccountTokenConfigs, "readClerkAccountTokenConfigs");
async function verifyAccountTokenWithConfig(token, config) {
  const { payload } = await jwtVerify(token, getRemoteJwks(config.jwksUrl), {
    issuer: config.issuer,
    algorithms: ["RS256"],
    clockTolerance: 5,
    requiredClaims: ["sub", "exp"]
  });
  if (typeof payload.sub !== "string" || !payload.sub.trim()) throw new Error("Token subject is required");
  if (!isAllowedAccountToken(payload, [config.oauthClientId, ...config.extraClientIds ?? []])) {
    throw new Error("Token audience is not allowed");
  }
  return payload.sub;
}
__name(verifyAccountTokenWithConfig, "verifyAccountTokenWithConfig");
function looksLikeJwt(value) {
  return value.split(".").length === 3;
}
__name(looksLikeJwt, "looksLikeJwt");
function accountTokenCandidates(request) {
  const explicit = request.headers.get(ACCOUNT_TOKEN_HEADER)?.trim().replace(/^Bearer\s+/i, "") ?? "";
  const bearer = readBearerToken(request);
  return [...new Set([explicit, bearer].filter((token) => token && looksLikeJwt(token)))];
}
__name(accountTokenCandidates, "accountTokenCandidates");
async function verifyAccountToken(token, env) {
  const configs = readClerkAccountTokenConfigs(env);
  const claimedIssuer = decodeJwt(token).iss;
  const config = typeof claimedIssuer === "string" ? configs.find((candidate) => candidate.issuer === claimedIssuer) : void 0;
  if (!config) throw new Error("Token issuer is not allowed");
  return await verifyAccountTokenWithConfig(token, config);
}
__name(verifyAccountToken, "verifyAccountToken");
async function hasValidBearerAccountToken(request, env) {
  const token = readBearerToken(request);
  if (!looksLikeJwt(token)) return false;
  try {
    await verifyAccountToken(token, env);
    return true;
  } catch {
    return false;
  }
}
__name(hasValidBearerAccountToken, "hasValidBearerAccountToken");
async function authenticateAccount(request, env) {
  for (const token of accountTokenCandidates(request)) {
    try {
      return await verifyAccountToken(token, env);
    } catch {
    }
  }
  return null;
}
__name(authenticateAccount, "authenticateAccount");
function linearGraphqlUrl(env) {
  const configured = env.LINEAR_API_BASE_URL?.trim() || "https://api.linear.app/graphql";
  const url = new URL(configured);
  if (url.pathname === "/") url.pathname = "/graphql";
  return url.toString();
}
__name(linearGraphqlUrl, "linearGraphqlUrl");
async function verifyLinearViewerOrganization(request, env) {
  const authorization = readAuthorizationHeader(request);
  if (!authorization) {
    return {
      authorized: false,
      response: json2({ ok: false, error: "Linear authorization token is required" }, { status: 401 })
    };
  }
  if (await hasValidBearerAccountToken(request, env)) {
    return {
      authorized: false,
      response: json2({ ok: false, error: "Linear authorization token is required" }, { status: 401 })
    };
  }
  const tokenHash = await sha256Hex(authorization);
  const cached = linearOrganizationByTokenHash.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    return { authorized: true, organizationId: cached.organizationId };
  }
  if (cached) linearOrganizationByTokenHash.delete(tokenHash);
  let response;
  try {
    response = await fetch(linearGraphqlUrl(env), {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: JSON.stringify({ query: "query { viewer { organization { id } } }" })
    });
  } catch {
    return {
      authorized: false,
      response: json2({ ok: false, error: "Linear authorization check failed" }, { status: 502 })
    };
  }
  const payload = await response.json().catch(() => null);
  const record = isRecord(payload) ? payload : null;
  const data = readNested(record, "data");
  const viewer = readNested(data, "viewer");
  const organization = readNested(viewer, "organization");
  const organizationId = readString(organization, "id");
  if (!response.ok || !organizationId || Array.isArray(record?.errors) && record.errors.length > 0) {
    const status = response.status === 401 || response.status === 403 || response.ok ? 401 : 502;
    return {
      authorized: false,
      response: json2({ ok: false, error: status === 401 ? "Invalid Linear authorization token" : "Linear authorization check failed" }, { status })
    };
  }
  linearOrganizationByTokenHash.set(tokenHash, {
    organizationId,
    expiresAt: Date.now() + LINEAR_AUTH_CACHE_TTL_MS
  });
  if (linearOrganizationByTokenHash.size > MAX_LINEAR_AUTH_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [hash, entry] of linearOrganizationByTokenHash) {
      if (entry.expiresAt <= now) linearOrganizationByTokenHash.delete(hash);
    }
    while (linearOrganizationByTokenHash.size > MAX_LINEAR_AUTH_CACHE_ENTRIES) {
      const oldest = linearOrganizationByTokenHash.keys().next().value;
      if (!oldest) break;
      linearOrganizationByTokenHash.delete(oldest);
    }
  }
  return { authorized: true, organizationId };
}
__name(verifyLinearViewerOrganization, "verifyLinearViewerOrganization");

// src/linearAgentCore.ts
var MAX_LINEAR_AGENT_BODY_BYTES = 64 * 1024;
var LINEAR_AGENT_INVALID_GRANT_GRACE_MS = 45e3;
var LINEAR_AGENT_REFRESH_LEASE_MS = 35e3;
var MAX_LINEAR_AGENT_TEXT_BYTES = 20 * 1024;
var MAX_LINEAR_AGENT_TOKEN_LENGTH = 4096;
var MAX_LINEAR_AGENT_ID_LENGTH = 200;
var MAX_LINEAR_AGENT_PLAN_STEPS = 50;
var MAX_LINEAR_AGENT_EXTERNAL_URLS = 20;
var MAX_LINEAR_AGENT_URL_LENGTH = 2048;
var MAX_LINEAR_AGENT_LABEL_LENGTH = 200;
var MAX_LINEAR_AGENT_MEMBERS = 500;
var LINEAR_AGENT_CLAIM_STALE_MS = 15 * 6e4;
var LINEAR_AGENT_REFRESH_WINDOW_MS = 10 * 6e4;
var LINEAR_AGENT_SESSION_RETENTION_DAYS = 90;
var LINEAR_AGENT_ACK_BODY = "On it \u2014 DAEX is starting a lane for this issue.";
var LINEAR_AGENT_ACTIVITY_TYPES = /* @__PURE__ */ new Set(["thought", "action", "elicitation", "response", "error"]);
var LINEAR_AGENT_EPHEMERAL_TYPES = /* @__PURE__ */ new Set(["thought", "action"]);
var LINEAR_AGENT_ELICITATION_SIGNALS = /* @__PURE__ */ new Set(["select", "auth"]);
var LINEAR_AGENT_PLAN_STATUSES = /* @__PURE__ */ new Set(["pending", "inProgress", "completed", "canceled"]);
var LINEAR_AGENT_SETTLED_STATE_TYPES = /* @__PURE__ */ new Set(["started", "completed", "canceled"]);
var linearViewerIdentityByTokenHash = /* @__PURE__ */ new Map();
var linearAgentRefreshByOrganization = /* @__PURE__ */ new Map();
function linearAgentError(status, error2) {
  return json2({ ok: false, error: error2 }, { status });
}
__name(linearAgentError, "linearAgentError");
function linearAgentFailureResponse(failure) {
  return linearAgentError(failure.status, failure.error);
}
__name(linearAgentFailureResponse, "linearAgentFailureResponse");
function utf8Length2(value) {
  return encoder2.encode(value).byteLength;
}
__name(utf8Length2, "utf8Length");
function toArrayBuffer(bytes) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
__name(toArrayBuffer, "toArrayBuffer");
function normalizeOAuthToken(value) {
  return typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";
}
__name(normalizeOAuthToken, "normalizeOAuthToken");
function linearOAuthTokenUrl(env) {
  return new URL("/oauth/token", linearGraphqlUrl(env)).toString();
}
__name(linearOAuthTokenUrl, "linearOAuthTokenUrl");
function linearTopicObject(env, topic) {
  return env.REPO_EVENTS.get(env.REPO_EVENTS.idFromName(topic));
}
__name(linearTopicObject, "linearTopicObject");
async function notifyLinearTopic(env, topic, frame) {
  try {
    const response = await linearTopicObject(env, topic).fetch("https://repo-events.internal/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic, frame })
    });
    if (!response.ok) throw new Error(`Topic Durable Object returned HTTP ${response.status}`);
  } catch (error2) {
    console.warn(JSON.stringify({
      kind: "linear_topic_notify_failed",
      topicKind: topic.slice(0, topic.indexOf(":")),
      error: error2 instanceof Error ? error2.message : String(error2)
    }));
  }
}
__name(notifyLinearTopic, "notifyLinearTopic");
async function readLinearAgentJsonBody(request) {
  if (contentLengthExceedsLimit(request.headers, MAX_LINEAR_AGENT_BODY_BYTES)) {
    return { ok: false, response: linearAgentError(413, "payload too large") };
  }
  const raw = await readBodyWithinLimit(request, MAX_LINEAR_AGENT_BODY_BYTES);
  if (!raw) {
    return { ok: false, response: linearAgentError(413, "payload too large") };
  }
  if (raw.byteLength === 0) return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw));
    if (!isRecord(parsed)) throw new Error("invalid payload");
    return { ok: true, body: parsed };
  } catch {
    return { ok: false, response: linearAgentError(400, "invalid json") };
  }
}
__name(readLinearAgentJsonBody, "readLinearAgentJsonBody");
async function importLinearAgentTokenKey(env) {
  const raw = env.LINEAR_AGENT_TOKEN_KEY?.trim();
  if (!raw) return null;
  let bytes;
  try {
    bytes = toArrayBuffer(base64ToBytes(raw.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    deliveryFailed("linear_agent", "configure", "invalid_config", "none");
    return null;
  }
  if (bytes.byteLength !== 32) {
    deliveryFailed("linear_agent", "configure", "invalid_config", "none");
    return null;
  }
  return await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
__name(importLinearAgentTokenKey, "importLinearAgentTokenKey");
function linearAgentTokenAad(organizationId) {
  return toArrayBuffer(encoder2.encode(`ade-linear-agent:${organizationId}`));
}
__name(linearAgentTokenAad, "linearAgentTokenAad");
async function encryptLinearAgentToken(key, organizationId, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: linearAgentTokenAad(organizationId) },
    key,
    encoder2.encode(token)
  );
  return `v1.${base64Encode(iv)}.${base64Encode(new Uint8Array(ciphertext))}`;
}
__name(encryptLinearAgentToken, "encryptLinearAgentToken");
async function decryptLinearAgentToken(key, organizationId, value) {
  const [version, ivPart, ciphertextPart] = value.split(".");
  if (version !== "v1" || !ivPart || !ciphertextPart) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(base64ToBytes(ivPart)), additionalData: linearAgentTokenAad(organizationId) },
      key,
      toArrayBuffer(base64ToBytes(ciphertextPart))
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}
__name(decryptLinearAgentToken, "decryptLinearAgentToken");
function isLinearAuthenticationError(error2) {
  if (!isRecord(error2)) return false;
  const extensions = readNested(error2, "extensions");
  const type = readString(extensions, "type").toLowerCase();
  const code = readString(extensions, "code").toUpperCase();
  return type === "authentication error" || code === "AUTHENTICATION_ERROR";
}
__name(isLinearAuthenticationError, "isLinearAuthenticationError");
async function linearGraphqlRequest(env, authorization, query, variables) {
  let response;
  try {
    response = await fetch(linearGraphqlUrl(env), {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(variables ? { query, variables } : { query })
    });
  } catch {
    return { ok: false, status: 502, error: "Linear request failed" };
  }
  const payload = await response.json().catch(() => null);
  const record = isRecord(payload) ? payload : null;
  const errors = Array.isArray(record?.errors) ? record.errors : [];
  if (response.status === 401 || response.status === 403 || errors.some(isLinearAuthenticationError)) {
    return { ok: false, status: 401, error: "Linear rejected the token" };
  }
  const data = readNested(record, "data");
  if (!response.ok || errors.length > 0 || !data) {
    const message2 = readString(isRecord(errors[0]) ? errors[0] : null, "message").slice(0, 300);
    return { ok: false, status: 502, error: message2 || `Linear request failed (HTTP ${response.status})` };
  }
  return { ok: true, data };
}
__name(linearGraphqlRequest, "linearGraphqlRequest");
async function verifyLinearViewerIdentity(request, env) {
  const authorization = readAuthorizationHeader(request);
  if (!authorization || await hasValidBearerAccountToken(request, env)) {
    return { authorized: false, response: linearAgentError(401, "Linear authorization token is required") };
  }
  const tokenHash = await sha256Hex(authorization);
  const cached = linearViewerIdentityByTokenHash.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    const { expiresAt: _expiresAt, ...viewer2 } = cached;
    return { authorized: true, viewer: viewer2 };
  }
  if (cached) linearViewerIdentityByTokenHash.delete(tokenHash);
  const result = await linearGraphqlRequest(
    env,
    authorization,
    "query AdeAgentViewer { viewer { id name displayName organization { id name } } }"
  );
  if (!result.ok) {
    return {
      authorized: false,
      response: result.status === 401 ? linearAgentError(401, "Invalid Linear authorization token") : linearAgentError(502, "Linear authorization check failed")
    };
  }
  const viewerRecord = readNested(result.data, "viewer");
  const organization = readNested(viewerRecord, "organization");
  const viewer = {
    linearUserId: readString(viewerRecord, "id"),
    displayName: readString(viewerRecord, "name") || readString(viewerRecord, "displayName"),
    organizationId: readString(organization, "id"),
    organizationName: readString(organization, "name")
  };
  if (!viewer.linearUserId || !viewer.organizationId) {
    return { authorized: false, response: linearAgentError(401, "Invalid Linear authorization token") };
  }
  linearViewerIdentityByTokenHash.set(tokenHash, { ...viewer, expiresAt: Date.now() + LINEAR_AUTH_CACHE_TTL_MS });
  evictExpiredCacheEntries(linearViewerIdentityByTokenHash, MAX_LINEAR_AUTH_CACHE_ENTRIES);
  return { authorized: true, viewer };
}
__name(verifyLinearViewerIdentity, "verifyLinearViewerIdentity");
async function authenticateLinearAgentAccount(request, env) {
  const accountId = await authenticateAccount(request, env);
  if (!accountId) {
    let reason = "missing";
    const candidates = accountTokenCandidates(request);
    if (!request.headers.get(ACCOUNT_TOKEN_HEADER)) reason = "missing";
    else if (candidates.length === 0) reason = "not_a_jwt";
    else {
      try {
        await verifyAccountToken(candidates[0], env);
      } catch (error2) {
        reason = error2 instanceof Error ? error2.message.slice(0, 120) : "invalid";
        if (/audience/i.test(reason)) {
          try {
            const claims = decodeJwt(candidates[0]);
            const client = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? String(claims.client_id) : Array.isArray(claims.aud) ? claims.aud.join(",") : typeof claims.aud === "string" ? claims.aud : null;
            reason = `${reason}; token client ${client ? client.slice(0, 80) : "none"}`;
          } catch {
          }
        }
      }
    }
    return { ok: false, response: json2({ ok: false, error: "DAEX account token is required", reason }, { status: 401 }) };
  }
  return { ok: true, accountId };
}
__name(authenticateLinearAgentAccount, "authenticateLinearAgentAccount");
async function authenticateLinearAgentCaller(request, env) {
  const account = await authenticateLinearAgentAccount(request, env);
  if (!account.ok) return account;
  const identity = await verifyLinearViewerIdentity(request, env);
  if (!identity.authorized) return { ok: false, response: identity.response };
  return { ok: true, caller: { accountId: account.accountId, viewer: identity.viewer } };
}
__name(authenticateLinearAgentCaller, "authenticateLinearAgentCaller");
async function readLinearAgentInstall(env, organizationId) {
  return await env.DB.prepare(`
      select org_id, org_name, app_user_id, access_token_enc, refresh_token_enc, expires_at,
             installed_by_account_id, installed_by_linear_user_id, fallback_mode, runner_account_id,
             installed_at, updated_at
        from linear_agent_installs
       where org_id = ?
       limit 1
    `).bind(organizationId).first();
}
__name(readLinearAgentInstall, "readLinearAgentInstall");
async function refreshLinearAgentToken(env, key, install, refreshToken) {
  const inFlight = linearAgentRefreshByOrganization.get(install.org_id);
  if (inFlight) return await inFlight;
  const refresh = refreshLinearAgentTokenOnce(env, key, install, refreshToken);
  linearAgentRefreshByOrganization.set(install.org_id, refresh);
  try {
    return await refresh;
  } finally {
    if (linearAgentRefreshByOrganization.get(install.org_id) === refresh) {
      linearAgentRefreshByOrganization.delete(install.org_id);
    }
  }
}
__name(refreshLinearAgentToken, "refreshLinearAgentToken");
async function refreshLinearAgentTokenOnce(env, key, install, refreshToken) {
  const clientId = env.LINEAR_APP_CLIENT_ID?.trim();
  if (!clientId) {
    deliveryFailed("linear_agent", "configure", "unconfigured", "none");
    return { ok: false, status: 503, error: "agent_not_configured" };
  }
  const updatedAt = Date.parse(install.updated_at);
  if (Number.isFinite(updatedAt) && Date.now() - updatedAt < LINEAR_AGENT_REFRESH_LEASE_MS) {
    return { ok: false, status: 502, error: "Linear token refresh is already in progress" };
  }
  const refreshStartedAt = (/* @__PURE__ */ new Date()).toISOString();
  const lease = await env.DB.prepare(`
      update linear_agent_installs
         set updated_at = ?
       where org_id = ? and access_token_enc = ? and refresh_token_enc = ? and updated_at = ?
    `).bind(refreshStartedAt, install.org_id, install.access_token_enc, install.refresh_token_enc, install.updated_at).run();
  if (lease.meta?.changes !== 1) {
    const latest = await readLinearAgentInstall(env, install.org_id);
    if (latest?.access_token_enc && (latest.access_token_enc !== install.access_token_enc || latest.refresh_token_enc !== install.refresh_token_enc)) {
      const rotated = await decryptLinearAgentToken(key, install.org_id, latest.access_token_enc);
      if (rotated) return { ok: true, accessToken: rotated };
    }
    return { ok: false, status: 502, error: "Linear token refresh is already in progress" };
  }
  let response;
  try {
    response = await fetch(linearOAuthTokenUrl(env), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }).toString(),
      signal: AbortSignal.timeout(3e4)
    });
  } catch {
    return { ok: false, status: 502, error: "Linear token refresh failed" };
  }
  const payload = await response.json().catch(() => null);
  const record = isRecord(payload) ? payload : null;
  const accessToken = readString(record, "access_token");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (!response.ok || !accessToken) {
    if (readString(record, "error") !== "invalid_grant") {
      return { ok: false, status: 502, error: "Linear token refresh failed" };
    }
    const current = await readLinearAgentInstall(env, install.org_id);
    if (current?.access_token_enc && (current.access_token_enc !== install.access_token_enc || current.refresh_token_enc !== install.refresh_token_enc)) {
      const rotated = await decryptLinearAgentToken(key, install.org_id, current.access_token_enc);
      if (rotated) return { ok: true, accessToken: rotated };
    }
    const expiresAt2 = install.expires_at ? Date.parse(install.expires_at) : Number.NaN;
    if (Number.isFinite(expiresAt2) && Date.now() - expiresAt2 < LINEAR_AGENT_INVALID_GRANT_GRACE_MS) {
      return { ok: false, status: 502, error: "Linear token refresh failed" };
    }
    const cleared = await env.DB.prepare(`
        update linear_agent_installs
           set access_token_enc = null, refresh_token_enc = null, expires_at = null, updated_at = ?
         where org_id = ? and access_token_enc = ?
           and refresh_token_enc = ? and updated_at = ?
      `).bind(now, install.org_id, install.access_token_enc, install.refresh_token_enc, refreshStartedAt).run();
    if (cleared.meta?.changes !== 1) {
      const latest = await readLinearAgentInstall(env, install.org_id);
      if (latest?.access_token_enc && (latest.access_token_enc !== install.access_token_enc || latest.refresh_token_enc !== install.refresh_token_enc)) {
        const rotated = await decryptLinearAgentToken(key, install.org_id, latest.access_token_enc);
        if (rotated) return { ok: true, accessToken: rotated };
      }
      return { ok: false, status: 502, error: "Linear token refresh changed concurrently" };
    }
    return { ok: false, status: 409, error: "agent_not_installed" };
  }
  const nextRefreshToken = readString(record, "refresh_token") || refreshToken;
  const expiresIn = Number(record?.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1e3).toISOString() : null;
  const persisted = await env.DB.prepare(`
      update linear_agent_installs
         set access_token_enc = ?, refresh_token_enc = ?, expires_at = ?, updated_at = ?
       where org_id = ? and access_token_enc = ? and refresh_token_enc = ? and updated_at = ?
    `).bind(
    await encryptLinearAgentToken(key, install.org_id, accessToken),
    await encryptLinearAgentToken(key, install.org_id, nextRefreshToken),
    expiresAt,
    now,
    install.org_id,
    install.access_token_enc,
    install.refresh_token_enc,
    refreshStartedAt
  ).run();
  if (persisted.meta?.changes !== 1) {
    const latest = await readLinearAgentInstall(env, install.org_id);
    if (latest?.access_token_enc && (latest.access_token_enc !== install.access_token_enc || latest.refresh_token_enc !== install.refresh_token_enc)) {
      const rotated = await decryptLinearAgentToken(key, install.org_id, latest.access_token_enc);
      if (rotated) return { ok: true, accessToken: rotated };
    }
    return { ok: false, status: 502, error: "Linear token refresh changed concurrently" };
  }
  return { ok: true, accessToken };
}
__name(refreshLinearAgentTokenOnce, "refreshLinearAgentTokenOnce");
async function linearAgentAccessToken(env, organizationId, forceRefresh) {
  const key = await importLinearAgentTokenKey(env);
  if (!key) {
    if (!env.LINEAR_AGENT_TOKEN_KEY?.trim() && (await readLinearAgentInstall(env, organizationId).catch(() => null))?.access_token_enc) {
      deliveryFailed("linear_agent", "configure", "unconfigured", "none");
    }
    return { ok: false, status: 503, error: "agent_not_configured" };
  }
  const install = await readLinearAgentInstall(env, organizationId);
  if (!install?.access_token_enc) return { ok: false, status: 409, error: "agent_not_installed" };
  const accessToken = await decryptLinearAgentToken(key, organizationId, install.access_token_enc);
  if (!accessToken) {
    deliveryFailed("linear_agent", "open_token", "unreadable", "none");
    return { ok: false, status: 500, error: "Linear agent token could not be read" };
  }
  const expiresAt = install.expires_at ? Date.parse(install.expires_at) : Number.NaN;
  const nearExpiry = Number.isFinite(expiresAt) && expiresAt - Date.now() < LINEAR_AGENT_REFRESH_WINDOW_MS;
  if (!forceRefresh && !nearExpiry) return { ok: true, accessToken, install };
  const refreshToken = install.refresh_token_enc ? await decryptLinearAgentToken(key, organizationId, install.refresh_token_enc) : null;
  if (!refreshToken) return { ok: true, accessToken, install };
  const refreshed = await refreshLinearAgentToken(env, key, install, refreshToken);
  if (refreshed.ok) return { ok: true, accessToken: refreshed.accessToken, install };
  if (refreshed.status !== 409 && !forceRefresh && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
    return { ok: true, accessToken, install };
  }
  return refreshed;
}
__name(linearAgentAccessToken, "linearAgentAccessToken");
async function linearAgentGraphql(env, organizationId, query, variables) {
  let token = await linearAgentAccessToken(env, organizationId, false);
  if (!token.ok) return token;
  let result = await linearGraphqlRequest(env, `Bearer ${token.accessToken}`, query, variables);
  if (!result.ok && result.status === 401) {
    const refreshed = await linearAgentAccessToken(env, organizationId, true);
    if (!refreshed.ok) return refreshed;
    if (refreshed.accessToken !== token.accessToken) {
      token = refreshed;
      result = await linearGraphqlRequest(env, `Bearer ${token.accessToken}`, query, variables);
    }
  }
  if (!result.ok) {
    return { ok: false, status: result.status === 401 ? 502 : result.status, error: result.status === 401 ? "Linear rejected the agent token" : result.error };
  }
  return { ok: true, data: result.data, install: token.install };
}
__name(linearAgentGraphql, "linearAgentGraphql");
async function createLinearAgentActivity(env, organizationId, sessionId, activity) {
  const input = { agentSessionId: sessionId, content: activity.content };
  if (activity.ephemeral) input.ephemeral = true;
  if (activity.signal) input.signal = activity.signal;
  if (activity.signalMetadata) input.signalMetadata = activity.signalMetadata;
  const result = await linearAgentGraphql(
    env,
    organizationId,
    "mutation AdeAgentActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success agentActivity { id } } }",
    { input }
  );
  if (!result.ok) return result;
  const payload = readNested(result.data, "agentActivityCreate");
  if (readBoolean(payload, "success") !== true) {
    return { ok: false, status: 502, error: "Linear did not accept the activity" };
  }
  return { ok: true, activityId: readString(readNested(payload, "agentActivity"), "id") || null };
}
__name(createLinearAgentActivity, "createLinearAgentActivity");
async function postLinearAgentAcknowledgement(env, organizationId, acknowledgement) {
  const result = await createLinearAgentActivity(env, organizationId, acknowledgement.sessionId, {
    content: acknowledgement.content,
    ephemeral: false,
    signal: null,
    signalMetadata: null
  });
  if (!result.ok) {
    if (result.status === 502) deliveryFailed("linear_agent", "acknowledge", "rejected", "none", true);
    console.warn(JSON.stringify({ kind: "linear_agent_ack_failed", status: result.status, error: result.error }));
  }
}
__name(postLinearAgentAcknowledgement, "postLinearAgentAcknowledgement");

// src/linearAgent.ts
async function routeLinearAgentSessionEvent(env, organizationId, action, payload, receivedAt) {
  const agentSession = readNested(payload, "agentSession");
  const sessionId = readString(agentSession, "id");
  if (!sessionId || sessionId.length > MAX_LINEAR_AGENT_ID_LENGTH) return null;
  if (action === "created") {
    const install = await readLinearAgentInstall(env, organizationId);
    if (!install?.access_token_enc) return null;
    const creator = readNested(agentSession, "creator");
    const creatorId = readString(creator, "id") || readString(agentSession, "creatorId");
    const issue = readNested(agentSession, "issue");
    const issueId = readString(issue, "id") || readString(agentSession, "issueId");
    const issueIdentifier = readString(issue, "identifier");
    const member = creatorId ? await env.DB.prepare("select account_id from linear_agent_members where org_id = ? and linear_user_id = ? limit 1").bind(organizationId, creatorId).first() : null;
    let routedAccountId = null;
    let routeReason = "unrouted";
    if (member?.account_id) {
      routedAccountId = member.account_id;
      routeReason = "member";
    } else if (install.fallback_mode === "runner" && install.runner_account_id) {
      routedAccountId = install.runner_account_id;
      routeReason = "runner";
    }
    await env.DB.prepare(`
        insert or ignore into linear_agent_sessions(
          session_id, org_id, issue_id, issue_identifier, creator_linear_user_id,
          routed_account_id, route_reason, created_at, updated_at
        )
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
      sessionId,
      organizationId,
      issueId || null,
      issueIdentifier || null,
      creatorId || null,
      routedAccountId,
      routeReason,
      receivedAt,
      receivedAt
    ).run();
    const session = await readLinearAgentSession(env, sessionId);
    if (!session || session.org_id !== organizationId) return null;
    const fresh = session.created_at === receivedAt;
    const cutoff = new Date(Date.now() - LINEAR_AGENT_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1e3).toISOString();
    await env.DB.prepare("delete from linear_agent_sessions where updated_at < ?").bind(cutoff).run();
    if (session.routed_account_id) {
      return {
        routed: true,
        accountId: session.routed_account_id,
        acknowledgement: fresh ? { sessionId, content: { type: "thought", body: LINEAR_AGENT_ACK_BODY } } : null
      };
    }
    const creatorName = readString(creator, "name") || "This Linear user";
    return {
      routed: false,
      acknowledgement: fresh ? {
        sessionId,
        content: {
          type: "error",
          body: `${creatorName} is not connected to DAEX yet. Open DAEX \u2192 Settings \u2192 Integrations \u2192 Linear and connect Linear to use the DAEX agent.`
        }
      } : null
    };
  }
  if (action === "prompted") {
    const session = await readLinearAgentSession(env, sessionId);
    if (!session || session.org_id !== organizationId) return null;
    await env.DB.prepare("update linear_agent_sessions set updated_at = ? where session_id = ?").bind(receivedAt, sessionId).run();
    return session.routed_account_id ? { routed: true, accountId: session.routed_account_id, acknowledgement: null } : { routed: false, acknowledgement: null };
  }
  return null;
}
__name(routeLinearAgentSessionEvent, "routeLinearAgentSessionEvent");
async function readLinearAgentSession(env, sessionId) {
  return await env.DB.prepare(`
      select session_id, org_id, issue_id, issue_identifier, routed_account_id,
             claimed_by_machine_id, claimed_at, created_at
        from linear_agent_sessions
       where session_id = ?
       limit 1
    `).bind(sessionId).first();
}
__name(readLinearAgentSession, "readLinearAgentSession");
async function linearAgentMemberAccountMatches(env, organizationId, accountId) {
  const row = await env.DB.prepare("select account_id from linear_agent_members where org_id = ? and account_id = ? limit 1").bind(organizationId, accountId).first();
  return row?.account_id === accountId;
}
__name(linearAgentMemberAccountMatches, "linearAgentMemberAccountMatches");
async function linearAgentStatus(env, caller) {
  const organizationId = caller.viewer.organizationId;
  const install = await readLinearAgentInstall(env, organizationId);
  const members = (await env.DB.prepare(`
      select linear_user_id, account_id, display_name, registered_at, last_seen_at
        from linear_agent_members
       where org_id = ?
       order by registered_at asc
       limit ?
    `).bind(organizationId, MAX_LINEAR_AGENT_MEMBERS).all()).results ?? [];
  const me = members.find((member) => member.linear_user_id === caller.viewer.linearUserId);
  const runnerAccountId = install?.runner_account_id ?? null;
  return {
    ok: true,
    orgId: organizationId,
    orgName: install?.org_name || caller.viewer.organizationName || null,
    installed: Boolean(install?.access_token_enc),
    appUserId: install?.app_user_id ?? null,
    installedAt: install?.installed_at ?? null,
    installedByMe: Boolean(install) && install?.installed_by_account_id === caller.accountId,
    fallbackMode: install?.fallback_mode === "runner" ? "runner" : "reply",
    runnerIsMe: runnerAccountId === caller.accountId,
    runnerConfigured: Boolean(runnerAccountId),
    me: {
      linearUserId: caller.viewer.linearUserId,
      registered: me?.account_id === caller.accountId,
      routedToOtherAccount: Boolean(me) && me?.account_id !== caller.accountId
    },
    members: members.map((member) => ({
      linearUserId: member.linear_user_id,
      displayName: member.display_name ?? "",
      isMe: member.account_id === caller.accountId,
      registeredAt: member.registered_at,
      lastSeenAt: member.last_seen_at
    }))
  };
}
__name(linearAgentStatus, "linearAgentStatus");
async function upsertLinearAgentMember(env, caller, now, options) {
  await env.DB.prepare(`
      insert into linear_agent_members(org_id, linear_user_id, account_id, display_name, registered_at, last_seen_at)
      values (?, ?, ?, ?, ?, ?)
      on conflict(org_id, linear_user_id) do update set
        registered_at = case
          when linear_agent_members.account_id = excluded.account_id then linear_agent_members.registered_at
          else excluded.registered_at
        end,
        account_id = excluded.account_id,
        display_name = excluded.display_name,
        last_seen_at = excluded.last_seen_at
      where linear_agent_members.account_id = excluded.account_id or ? = 1
    `).bind(
    caller.viewer.organizationId,
    caller.viewer.linearUserId,
    caller.accountId,
    caller.viewer.displayName || null,
    now,
    now,
    options.replace ? 1 : 0
  ).run();
}
__name(upsertLinearAgentMember, "upsertLinearAgentMember");
function parseLinearAgentExpiresAt(value) {
  if (value === void 0 || value === null || value === "") return { ok: true, value: null };
  let milliseconds = Number.NaN;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    milliseconds = value < 1e12 ? value * 1e3 : value;
  } else if (typeof value === "string") {
    milliseconds = Date.parse(value);
  }
  if (!Number.isFinite(milliseconds)) return { ok: false };
  return { ok: true, value: new Date(milliseconds).toISOString() };
}
__name(parseLinearAgentExpiresAt, "parseLinearAgentExpiresAt");
async function handleLinearAgentInstall(request, env) {
  const key = await importLinearAgentTokenKey(env);
  if (!key) return linearAgentError(503, "agent_not_configured");
  const auth = await authenticateLinearAgentCaller(request, env);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await readLinearAgentJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const accessToken = normalizeOAuthToken(body.accessToken);
  if (!accessToken || accessToken.length > MAX_LINEAR_AGENT_TOKEN_LENGTH) {
    return linearAgentError(400, "accessToken is required");
  }
  const hasRefreshToken = body.refreshToken !== void 0 && body.refreshToken !== null && body.refreshToken !== "";
  const refreshToken = hasRefreshToken ? normalizeOAuthToken(body.refreshToken) : "";
  if (hasRefreshToken && (!refreshToken || refreshToken.length > MAX_LINEAR_AGENT_TOKEN_LENGTH)) {
    return linearAgentError(400, "refreshToken must be a string");
  }
  const expiresAt = parseLinearAgentExpiresAt(body.expiresAt);
  if (!expiresAt.ok) return linearAgentError(400, "expiresAt must be an ISO timestamp or epoch time");
  const app = await linearGraphqlRequest(
    env,
    `Bearer ${accessToken}`,
    "query AdeAgentInstall { viewer { id } organization { id name urlKey } }"
  );
  if (!app.ok) {
    return app.status === 401 ? linearAgentError(400, "Linear rejected the app token") : linearAgentError(502, app.error);
  }
  const appUserId = readString(readNested(app.data, "viewer"), "id");
  const organization = readNested(app.data, "organization");
  const organizationId = readString(organization, "id");
  if (!appUserId || !organizationId) return linearAgentError(502, "Linear returned an incomplete app identity");
  if (organizationId !== caller.viewer.organizationId) {
    return linearAgentError(403, "The app token belongs to a different Linear workspace");
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare(`
      insert into linear_agent_installs(
        org_id, org_name, app_user_id, access_token_enc, refresh_token_enc, expires_at,
        installed_by_account_id, installed_by_linear_user_id, installed_at, updated_at
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(org_id) do update set
        org_name = excluded.org_name,
        app_user_id = excluded.app_user_id,
        access_token_enc = excluded.access_token_enc,
        refresh_token_enc = excluded.refresh_token_enc,
        expires_at = excluded.expires_at,
        fallback_mode = case
          when linear_agent_installs.installed_by_account_id = excluded.installed_by_account_id then linear_agent_installs.fallback_mode
          else 'reply'
        end,
        runner_account_id = case
          when linear_agent_installs.installed_by_account_id = excluded.installed_by_account_id then linear_agent_installs.runner_account_id
          else null
        end,
        installed_by_account_id = excluded.installed_by_account_id,
        installed_by_linear_user_id = excluded.installed_by_linear_user_id,
        installed_at = excluded.installed_at,
        updated_at = excluded.updated_at
    `).bind(
    organizationId,
    readString(organization, "name") || caller.viewer.organizationName || null,
    appUserId,
    await encryptLinearAgentToken(key, organizationId, accessToken),
    refreshToken ? await encryptLinearAgentToken(key, organizationId, refreshToken) : null,
    expiresAt.value,
    caller.accountId,
    caller.viewer.linearUserId,
    now,
    now
  ).run();
  await upsertLinearAgentMember(env, caller, now, { replace: true });
  return json2(await linearAgentStatus(env, caller));
}
__name(handleLinearAgentInstall, "handleLinearAgentInstall");
async function handleLinearAgentUninstall(request, env) {
  const auth = await authenticateLinearAgentCaller(request, env);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const install = await readLinearAgentInstall(env, caller.viewer.organizationId);
  if (!install) return linearAgentError(404, "agent_not_installed");
  if (install.installed_by_account_id !== caller.accountId) {
    return linearAgentError(403, "Only the account that installed the DAEX agent can remove it");
  }
  await env.DB.prepare("delete from linear_agent_installs where org_id = ? and installed_by_account_id = ?").bind(caller.viewer.organizationId, caller.accountId).run();
  return json2(await linearAgentStatus(env, caller));
}
__name(handleLinearAgentUninstall, "handleLinearAgentUninstall");
async function handleLinearAgentStatus(request, env) {
  const auth = await authenticateLinearAgentCaller(request, env);
  if (!auth.ok) return auth.response;
  return json2(await linearAgentStatus(env, auth.caller));
}
__name(handleLinearAgentStatus, "handleLinearAgentStatus");
async function handleLinearAgentMemberRegistration(request, env) {
  const auth = await authenticateLinearAgentCaller(request, env);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  if (request.method === "DELETE") {
    await env.DB.prepare("delete from linear_agent_members where org_id = ? and linear_user_id = ? and account_id = ?").bind(caller.viewer.organizationId, caller.viewer.linearUserId, caller.accountId).run();
  } else {
    const replace = new URL(request.url).searchParams.get("replace") === "1";
    await upsertLinearAgentMember(env, caller, (/* @__PURE__ */ new Date()).toISOString(), { replace });
  }
  return json2(await linearAgentStatus(env, caller));
}
__name(handleLinearAgentMemberRegistration, "handleLinearAgentMemberRegistration");
async function handleLinearAgentSettings(request, env) {
  const auth = await authenticateLinearAgentCaller(request, env);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await readLinearAgentJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  if (body.fallbackMode !== void 0 && body.fallbackMode !== "reply" && body.fallbackMode !== "runner") {
    return linearAgentError(400, "fallbackMode must be 'reply' or 'runner'");
  }
  if (body.runner !== void 0 && body.runner !== null && body.runner !== "self") {
    return linearAgentError(400, "runner must be 'self' or null");
  }
  const install = await readLinearAgentInstall(env, caller.viewer.organizationId);
  if (!install) return linearAgentError(404, "agent_not_installed");
  if (install.installed_by_account_id !== caller.accountId) {
    return linearAgentError(403, "Only the account that installed the DAEX agent can change its settings");
  }
  const fallbackMode = body.fallbackMode === void 0 ? install.fallback_mode : body.fallbackMode;
  const runnerAccountId = body.runner === void 0 ? install.runner_account_id : body.runner === "self" ? caller.accountId : null;
  await env.DB.prepare(`
      update linear_agent_installs
         set fallback_mode = ?, runner_account_id = ?, updated_at = ?
       where org_id = ? and installed_by_account_id = ?
    `).bind(fallbackMode, runnerAccountId, (/* @__PURE__ */ new Date()).toISOString(), caller.viewer.organizationId, caller.accountId).run();
  return json2(await linearAgentStatus(env, caller));
}
__name(handleLinearAgentSettings, "handleLinearAgentSettings");
async function readRoutedLinearAgentSession(env, sessionId, accountId) {
  const session = await readLinearAgentSession(env, sessionId);
  if (!session) return { ok: false, response: linearAgentError(404, "Unknown agent session") };
  if (!session.routed_account_id || session.routed_account_id !== accountId) {
    return { ok: false, response: linearAgentError(403, "forbidden") };
  }
  return { ok: true, session };
}
__name(readRoutedLinearAgentSession, "readRoutedLinearAgentSession");
async function handleLinearAgentClaim(env, accountId, sessionId, body) {
  const machineId = readString(body, "machineId");
  if (!machineId || machineId.length > MAX_LINEAR_AGENT_ID_LENGTH) {
    return linearAgentError(400, "machineId is required");
  }
  const routed = await readRoutedLinearAgentSession(env, sessionId, accountId);
  if (!routed.ok) return routed.response;
  const now = /* @__PURE__ */ new Date();
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - LINEAR_AGENT_CLAIM_STALE_MS).toISOString();
  await env.DB.prepare(`
      update linear_agent_sessions
         set claimed_by_machine_id = ?, claimed_at = ?, updated_at = ?
       where session_id = ?
         and routed_account_id = ?
         and (
           claimed_by_machine_id is null
           or claimed_by_machine_id = ?
           or claimed_at is null
           or claimed_at < ?
         )
    `).bind(machineId, nowIso, nowIso, sessionId, accountId, machineId, staleBefore).run();
  const session = await readLinearAgentSession(env, sessionId);
  const claimedByMachineId = session?.claimed_by_machine_id ?? null;
  return json2({ ok: true, claimed: claimedByMachineId === machineId, claimedByMachineId });
}
__name(handleLinearAgentClaim, "handleLinearAgentClaim");
function parseLinearAgentActivity(body) {
  const content = readNested(body, "content");
  if (!content) return { ok: false, error: "content is required" };
  const type = readString(content, "type");
  if (!LINEAR_AGENT_ACTIVITY_TYPES.has(type)) {
    return { ok: false, error: "content.type must be thought, action, elicitation, response, or error" };
  }
  if (body.ephemeral !== void 0 && typeof body.ephemeral !== "boolean") {
    return { ok: false, error: "ephemeral must be a boolean" };
  }
  const ephemeral = body.ephemeral === true;
  if (ephemeral && !LINEAR_AGENT_EPHEMERAL_TYPES.has(type)) {
    return { ok: false, error: "only thought and action activities may be ephemeral" };
  }
  const normalized = { type };
  const fields = type === "action" ? [
    { key: "action", required: true, nonEmpty: true },
    { key: "parameter", required: true, nonEmpty: false },
    { key: "result", required: false, nonEmpty: false }
  ] : [{ key: "body", required: true, nonEmpty: true }];
  for (const field of fields) {
    const value = content[field.key];
    if (value === void 0 || value === null) {
      if (field.required) return { ok: false, error: `content.${field.key} is required` };
      continue;
    }
    if (typeof value !== "string" || field.nonEmpty && !value.trim()) {
      return { ok: false, error: `content.${field.key} must be a${field.nonEmpty ? " non-empty" : ""} string` };
    }
    if (utf8Length2(value) > MAX_LINEAR_AGENT_TEXT_BYTES) {
      return { ok: false, error: `content.${field.key} exceeds ${MAX_LINEAR_AGENT_TEXT_BYTES} bytes` };
    }
    normalized[field.key] = value;
  }
  let signal = null;
  let signalMetadata = null;
  if (type === "elicitation") {
    if (content.signal !== void 0 && content.signal !== null) {
      if (typeof content.signal !== "string" || !LINEAR_AGENT_ELICITATION_SIGNALS.has(content.signal)) {
        return { ok: false, error: "content.signal must be 'select' or 'auth'" };
      }
      signal = content.signal;
    }
    if (content.signalMetadata !== void 0 && content.signalMetadata !== null) {
      if (!isRecord(content.signalMetadata)) return { ok: false, error: "content.signalMetadata must be an object" };
      if (utf8Length2(JSON.stringify(content.signalMetadata)) > MAX_LINEAR_AGENT_TEXT_BYTES) {
        return { ok: false, error: `content.signalMetadata exceeds ${MAX_LINEAR_AGENT_TEXT_BYTES} bytes` };
      }
      signalMetadata = content.signalMetadata;
    }
    if (signal === "select") {
      const rawOptions = Array.isArray(signalMetadata?.options) ? signalMetadata.options : [];
      const options = rawOptions.map((option) => typeof option === "string" ? { label: option, value: option } : isRecord(option) && typeof option.label === "string" ? { label: option.label, value: typeof option.value === "string" ? option.value : option.label } : null).filter((option) => option != null);
      if (options.length === 0) return { ok: false, error: "a select elicitation needs options" };
      signalMetadata = { ...signalMetadata ?? {}, options };
    }
  }
  return { ok: true, activity: { content: normalized, ephemeral, signal, signalMetadata } };
}
__name(parseLinearAgentActivity, "parseLinearAgentActivity");
function parseLinearAgentExternalUrls(value, key) {
  if (!Array.isArray(value) || value.length > MAX_LINEAR_AGENT_EXTERNAL_URLS) {
    return { ok: false, error: `${key} must be an array of at most ${MAX_LINEAR_AGENT_EXTERNAL_URLS} links` };
  }
  const urls = [];
  for (const entry of value) {
    const record = isRecord(entry) ? entry : null;
    const label = readString(record, "label");
    const url = readString(record, "url");
    if (!label || label.length > MAX_LINEAR_AGENT_LABEL_LENGTH || !isHttpUrl(url)) {
      return { ok: false, error: `${key} entries need a label and an http(s) url` };
    }
    urls.push({ label, url });
  }
  return { ok: true, urls };
}
__name(parseLinearAgentExternalUrls, "parseLinearAgentExternalUrls");
function isHttpUrl(value) {
  if (!value || value.length > MAX_LINEAR_AGENT_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}
__name(isHttpUrl, "isHttpUrl");
function parseLinearAgentSessionUpdate(body) {
  const input = {};
  if (body.plan !== void 0) {
    if (!Array.isArray(body.plan) || body.plan.length > MAX_LINEAR_AGENT_PLAN_STEPS) {
      return { ok: false, error: `plan must be an array of at most ${MAX_LINEAR_AGENT_PLAN_STEPS} steps` };
    }
    const plan = [];
    for (const step of body.plan) {
      const record = isRecord(step) ? step : null;
      const content = readString(record, "content");
      const status = readString(record, "status");
      if (!content || utf8Length2(content) > MAX_LINEAR_AGENT_TEXT_BYTES || !LINEAR_AGENT_PLAN_STATUSES.has(status)) {
        return { ok: false, error: "plan steps need content and a status of pending, inProgress, completed, or canceled" };
      }
      plan.push({ content, status });
    }
    input.plan = plan;
  }
  for (const key of ["externalUrls", "addedExternalUrls"]) {
    if (body[key] === void 0) continue;
    const parsed = parseLinearAgentExternalUrls(body[key], key);
    if (!parsed.ok) return parsed;
    input[key] = parsed.urls;
  }
  if (body.removedExternalUrls !== void 0) {
    const removed = body.removedExternalUrls;
    if (!Array.isArray(removed) || removed.length > MAX_LINEAR_AGENT_EXTERNAL_URLS || !removed.every((url) => typeof url === "string" && isHttpUrl(url))) {
      return { ok: false, error: "removedExternalUrls must be an array of http(s) urls" };
    }
    input.removedExternalUrls = removed;
  }
  if (Object.keys(input).length === 0) return { ok: false, error: "nothing to update" };
  return { ok: true, input };
}
__name(parseLinearAgentSessionUpdate, "parseLinearAgentSessionUpdate");
async function handleLinearAgentActivity(env, accountId, sessionId, body) {
  const routed = await readRoutedLinearAgentSession(env, sessionId, accountId);
  if (!routed.ok) return routed.response;
  const parsed = parseLinearAgentActivity(body);
  if (!parsed.ok) return linearAgentError(400, parsed.error);
  const result = await createLinearAgentActivity(env, routed.session.org_id, sessionId, parsed.activity);
  if (!result.ok) return linearAgentFailureResponse(result);
  return json2({ ok: true, activityId: result.activityId });
}
__name(handleLinearAgentActivity, "handleLinearAgentActivity");
async function handleLinearAgentSessionUpdate(env, accountId, sessionId, body) {
  const routed = await readRoutedLinearAgentSession(env, sessionId, accountId);
  if (!routed.ok) return routed.response;
  const parsed = parseLinearAgentSessionUpdate(body);
  if (!parsed.ok) return linearAgentError(400, parsed.error);
  const result = await linearAgentGraphql(
    env,
    routed.session.org_id,
    "mutation AdeAgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }",
    { id: sessionId, input: parsed.input }
  );
  if (!result.ok) return linearAgentFailureResponse(result);
  if (readBoolean(readNested(result.data, "agentSessionUpdate"), "success") !== true) {
    return linearAgentError(502, "Linear did not accept the session update");
  }
  return json2({ ok: true });
}
__name(handleLinearAgentSessionUpdate, "handleLinearAgentSessionUpdate");
async function handleLinearAgentStart(env, accountId, sessionId) {
  const routed = await readRoutedLinearAgentSession(env, sessionId, accountId);
  if (!routed.ok) return routed.response;
  const { session } = routed;
  if (!session.issue_id) return json2({ ok: true, stateChanged: false, stateId: null, delegateChanged: false });
  const issueResult = await linearAgentGraphql(
    env,
    session.org_id,
    "query AdeAgentIssue($id: String!) { issue(id: $id) { id delegate { id } state { id type } team { states { nodes { id type position } } } } }",
    { id: session.issue_id }
  );
  if (!issueResult.ok) return linearAgentFailureResponse(issueResult);
  const issue = readNested(issueResult.data, "issue");
  if (!issue) return linearAgentError(404, "Linear issue not found");
  let stateId = null;
  const stateType = readString(readNested(issue, "state"), "type");
  if (!LINEAR_AGENT_SETTLED_STATE_TYPES.has(stateType)) {
    const nodes = readNested(readNested(issue, "team"), "states")?.nodes;
    const started = (Array.isArray(nodes) ? nodes : []).filter((node2) => isRecord(node2) && readString(node2, "type") === "started").sort((left, right) => Number(left.position ?? 0) - Number(right.position ?? 0))[0];
    stateId = readString(started, "id") || null;
  }
  const delegateId = readNested(issue, "delegate") ? null : issueResult.install.app_user_id;
  const errors = [];
  const update = /* @__PURE__ */ __name(async (input) => {
    const result = await linearAgentGraphql(
      env,
      session.org_id,
      "mutation AdeAgentIssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
      { id: session.issue_id, input }
    );
    if (!result.ok) {
      errors.push(result.error);
      return false;
    }
    const success = readBoolean(readNested(result.data, "issueUpdate"), "success") === true;
    if (!success) errors.push("Linear did not accept the issue update");
    return success;
  }, "update");
  const stateChanged = stateId ? await update({ stateId }) : false;
  const delegateChanged = delegateId ? await update({ delegateId }) : false;
  return json2({
    ok: true,
    stateChanged,
    stateId: stateChanged ? stateId : null,
    delegateChanged,
    ...errors.length > 0 ? { errors } : {}
  });
}
__name(handleLinearAgentStart, "handleLinearAgentStart");
async function subscribeLinearTopic(env, topic) {
  return await linearTopicObject(env, topic).fetch(
    new Request(`https://repo-events.internal/subscribe?topic=${encodeURIComponent(topic)}`, {
      headers: { upgrade: "websocket" }
    })
  );
}
__name(subscribeLinearTopic, "subscribeLinearTopic");
async function handleLinearAgentSubscription(request, env) {
  const upgradeRequired = requireWebSocketUpgrade(request);
  if (upgradeRequired) return upgradeRequired;
  const account = await authenticateLinearAgentAccount(request, env);
  if (!account.ok) return account.response;
  return await subscribeLinearTopic(env, `linear-account:${account.accountId}`);
}
__name(handleLinearAgentSubscription, "handleLinearAgentSubscription");
async function handleLinearAgentRequest(request, env, pathname) {
  const parts = pathname.split("/").filter(Boolean).slice(2);
  const route = parts.join("/");
  if (route === "install") {
    if (request.method === "POST") return await handleLinearAgentInstall(request, env);
    if (request.method === "DELETE") return await handleLinearAgentUninstall(request, env);
    return text2("method not allowed", 405);
  }
  if (route === "status") {
    if (request.method !== "GET") return text2("method not allowed", 405);
    return await handleLinearAgentStatus(request, env);
  }
  if (route === "members/register") {
    if (request.method !== "POST" && request.method !== "DELETE") return text2("method not allowed", 405);
    return await handleLinearAgentMemberRegistration(request, env);
  }
  if (route === "settings") {
    if (request.method !== "PUT") return text2("method not allowed", 405);
    return await handleLinearAgentSettings(request, env);
  }
  if (route === "subscribe") return await handleLinearAgentSubscription(request, env);
  if (parts.length === 3 && parts[0] === "sessions") {
    const action = parts[2];
    if (action !== "claim" && action !== "activities" && action !== "update" && action !== "start") {
      return text2("not found", 404);
    }
    if (request.method !== "POST") return text2("method not allowed", 405);
    let sessionId = "";
    try {
      sessionId = decodeURIComponent(parts[1] ?? "").trim();
    } catch {
      sessionId = "";
    }
    if (!sessionId || sessionId.length > MAX_LINEAR_AGENT_ID_LENGTH) return linearAgentError(400, "sessionId is invalid");
    const account = await authenticateLinearAgentAccount(request, env);
    if (!account.ok) return account.response;
    if (action === "start") return await handleLinearAgentStart(env, account.accountId, sessionId);
    const parsed = await readLinearAgentJsonBody(request);
    if (!parsed.ok) return parsed.response;
    if (action === "claim") return await handleLinearAgentClaim(env, account.accountId, sessionId, parsed.body);
    if (action === "activities") return await handleLinearAgentActivity(env, account.accountId, sessionId, parsed.body);
    return await handleLinearAgentSessionUpdate(env, account.accountId, sessionId, parsed.body);
  }
  return text2("not found", 404);
}
__name(handleLinearAgentRequest, "handleLinearAgentRequest");

// ../desktop/src/shared/brand.ts
var NAME = "DAEX";
var FORMER_NAME = "ADE";
var BRAND = Object.freeze({
  /** Display name, written in capitals: "DAEX" (said "dax"; "a DAEX chat"). */
  NAME,
  /** The name the product had before; for "formerly ADE" notes and search. */
  FORMER_NAME,
  /** First mention in onboarding, release notes and the site. */
  INTRO_NAME: `${NAME} (formerly ${FORMER_NAME})`,
  /** Primary CLI command. */
  CLI: "daex",
  /** The old command; stays installed as a permanent alias. */
  LEGACY_CLI: "ade",
  /** Old domain. Sign-in and API hosts stay here while released clients call them. */
  LEGACY_DOMAIN: "ade-app.dev",
  /**
   * Every scheme the apps register with the OS and every link parser accepts.
   * Desktop: `build.protocols` in apps/desktop/package.json and
   * `registerAdeProtocolHandler`; iOS: `CFBundleURLSchemes` in
   * apps/ios/ADE/Info.plist.
   */
  LINK_SCHEMES: ["ade", "daex"],
  /**
   * The scheme newly made links use: `daex`. The account server's minimum
   * version (`clientUpdateGate.ts`) keeps every app that registers only
   * `ade://` from running, so nothing has to mint `ade://` links any more.
   * The iOS copy is `Brand.linkSchemeForNewLinks`.
   */
  LINK_SCHEME_FOR_NEW_LINKS: "daex",
  /** Feature names. */
  CLOUD_NAME: `${NAME} Cloud`,
  BETA_NAME: `${NAME} Beta`,
  /**
   * The bots feature (code, types, keys and routes say `bot`; copy says
   * scout). Components read these and never write the word themselves.
   * A project's automatic one is still named "<Project> CTO".
   */
  BOTS_NAME: `${NAME} Scouts`,
  /** The top-bar tab and the iPhone tab. */
  BOTS_TAB_LABEL: "Scouts",
  /** People use their own AI plan on the issues of open source projects that joined. */
  UPSTREAM_NAME: `${NAME} Upstream`,
  /** The top-bar tab and the sidebar item. */
  UPSTREAM_TAB_LABEL: "Upstream",
  /** One of them, in running text: "a scout". Capitalise at a sentence start. */
  BOT_NOUN: "scout",
  BOTS_NOUN: "scouts"
});

// ../desktop/src/shared/automationWebhooks.ts
var WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
var WEBHOOK_PRESETS = [
  {
    value: "github",
    label: "GitHub",
    secretSource: "you",
    signedByDefault: true,
    signature: { scheme: "hmac", header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex" },
    secretName: "GITHUB_WEBHOOK_SECRET",
    eventPaths: ["headers.x-github-event", "body.action"],
    steps: [
      "Open your repository \u2192 Settings \u2192 Webhooks \u2192 Add webhook.",
      "Paste the URL into Payload URL and set Content type to application/json.",
      "Paste the signing secret into Secret.",
      "Pick the events you want (e.g. Issues), then Add webhook."
    ],
    sampleHeaders: { "x-github-event": "issues", "content-type": "application/json" },
    sampleBody: {
      action: "opened",
      issue: {
        number: 45,
        title: "Login button does nothing on Safari",
        body: "Steps: open /login in Safari 18, click Sign in. Nothing happens.",
        html_url: "https://github.com/acme/web/issues/45",
        user: { login: "bob" }
      },
      repository: { full_name: "acme/web" },
      sender: { login: "bob" }
    },
    suggestedFilters: [
      { path: "headers.x-github-event", op: "equals", value: "issues" },
      { path: "body.action", op: "equals", value: "opened" }
    ],
    suggestedPrompt: "Triage GitHub issue #{{trigger.body.issue.number}} in {{trigger.body.repository.full_name}}: {{trigger.body.issue.title}}\n\n{{trigger.body.issue.body}}\n\nReproduce it, find the cause, and propose a fix."
  },
  {
    value: "stripe",
    label: "Stripe",
    secretSource: "sender",
    signedByDefault: true,
    signature: { scheme: "stripe", header: "stripe-signature" },
    secretName: "STRIPE_WEBHOOK_SECRET",
    eventPaths: ["body.type"],
    steps: [
      "In Stripe, open Developers \u2192 Webhooks \u2192 Add endpoint.",
      "Paste the URL into Endpoint URL and choose the events to send.",
      `After saving, reveal the Signing secret (starts with whsec_). Save that value in ${BRAND.NAME} as the signing secret.`
    ],
    sampleHeaders: { "content-type": "application/json" },
    sampleBody: {
      id: "evt_1Q2w3E4r",
      type: "invoice.payment_failed",
      data: { object: { id: "in_1Q2w3E", customer_email: "dana@example.com", amount_due: 4900, attempt_count: 2 } }
    },
    suggestedFilters: [{ path: "body.type", op: "equals", value: "invoice.payment_failed" }],
    suggestedPrompt: "A Stripe payment failed for {{trigger.body.data.object.customer_email}} (invoice {{trigger.body.data.object.id}}, attempt {{trigger.body.data.object.attempt_count}}). Check our billing code for anything that could explain it."
  },
  {
    value: "linear",
    label: "Linear",
    secretSource: "sender",
    signedByDefault: true,
    signature: { scheme: "hmac", header: "linear-signature", prefix: "", encoding: "hex" },
    secretName: "LINEAR_WEBHOOK_SECRET",
    eventPaths: ["body.type", "body.action"],
    steps: [
      "In Linear, open Settings \u2192 API \u2192 Webhooks \u2192 New webhook.",
      "Paste the URL, pick the data types to send, and create it.",
      `Copy the signing secret Linear shows. Save that value in ${BRAND.NAME} as the signing secret.`
    ],
    sampleHeaders: { "content-type": "application/json", "linear-event": "Issue" },
    sampleBody: {
      action: "create",
      type: "Issue",
      data: { identifier: "ENG-112", title: "Export to CSV drops the last row", description: "Happens on every export over 100 rows." },
      url: "https://linear.app/acme/issue/ENG-112"
    },
    suggestedFilters: [{ path: "body.action", op: "equals", value: "create" }],
    suggestedPrompt: "New Linear issue {{trigger.body.data.identifier}}: {{trigger.body.data.title}}\n\n{{trigger.body.data.description}}"
  },
  {
    value: "sentry",
    label: "Sentry",
    secretSource: "sender",
    signedByDefault: true,
    signature: { scheme: "hmac", header: "sentry-hook-signature", prefix: "", encoding: "hex" },
    secretName: "SENTRY_WEBHOOK_SECRET",
    eventPaths: ["headers.sentry-hook-resource", "body.action"],
    steps: [
      "In Sentry, open Settings \u2192 Developer Settings \u2192 Custom Integrations \u2192 Create New Integration (Internal).",
      "Paste the URL into Webhook URL and enable the Issue or Error alerts you want.",
      `Copy the integration's Client Secret. Save that value in ${BRAND.NAME} as the signing secret.`
    ],
    sampleHeaders: { "content-type": "application/json", "sentry-hook-resource": "issue" },
    sampleBody: {
      action: "created",
      data: { issue: { id: "4512", title: "TypeError: Cannot read properties of undefined (reading 'id')", culprit: "app/routes/checkout.ts", web_url: "https://sentry.io/issues/4512/" } }
    },
    suggestedFilters: [{ path: "body.action", op: "equals", value: "created" }],
    suggestedPrompt: "Sentry reported a new error: {{trigger.body.data.issue.title}} in {{trigger.body.data.issue.culprit}} ({{trigger.body.data.issue.web_url}}). Find the cause and propose a fix."
  },
  {
    // Inbound mail: the relay turns a message to the hook's address into a
    // JSON delivery. No signature: the address itself is the secret.
    value: "email",
    label: "Email",
    secretSource: "you",
    signedByDefault: false,
    signature: { scheme: "hmac", header: "x-signature", prefix: "sha256=", encoding: "hex" },
    secretName: "EMAIL_SECRET",
    eventPaths: ["body.subject"],
    steps: [
      "Send or forward mail to the address. Anyone who has it can ring it, so share it like a password.",
      "Add a filter such as body.subject~invoice to run only for some mail. A filter on body.from sorts mail, but it is not a check: anyone can write any From line.",
      "Each message arrives as body.from, body.subject and body.text."
    ],
    sampleHeaders: { "content-type": "application/json", "x-ade-email": "1" },
    sampleBody: {
      from: "Billing <billing@example.com>",
      to: "you@example.com",
      subject: "Invoice 42: payment failed",
      text: "Your card was declined. We'll retry tomorrow."
    },
    suggestedFilters: [],
    suggestedPrompt: 'New email from {{trigger.body.from}}: "{{trigger.body.subject}}"\n\n{{trigger.body.text}}\n\nTell me only if it needs something from me.'
  },
  {
    value: "generic",
    label: "Anything else",
    secretSource: "you",
    signedByDefault: false,
    signature: { scheme: "hmac", header: "x-signature", prefix: "sha256=", encoding: "hex" },
    secretName: "WEBHOOK_SECRET",
    eventPaths: ["body.event", "body.type"],
    steps: [
      "Paste the URL wherever the service asks for a webhook or callback URL.",
      "If it can sign requests, give it the signing secret and turn on Require signature.",
      "Use Send test to see a delivery arrive before you wire up the real service."
    ],
    sampleHeaders: { "content-type": "application/json" },
    sampleBody: { event: "deploy.failed", service: "api", environment: "production", url: "https://example.com/deploys/812" },
    suggestedFilters: [],
    suggestedPrompt: "The {{trigger.body.service}} deploy to {{trigger.body.environment}} failed ({{trigger.body.url}}). Find out why."
  }
];

// ../desktop/src/shared/routineEventFilter.ts
var ROUTINE_EVENT_TYPES = [
  "github.pr_opened",
  "github.pr_updated",
  "github.pr_merged",
  "github.pr_closed",
  "github.pr_commented",
  "github.pr_review_submitted",
  "github.workflow_run_completed",
  "github.issue_opened",
  "github.issue_edited",
  "github.issue_closed",
  "github.issue_labeled",
  "github.issue_commented",
  "linear.issue_created",
  "linear.issue_updated",
  "linear.issue_assigned",
  "linear.issue_status_changed",
  "linear.issue_labeled",
  "linear.comment_created",
  "linear.project_update_posted",
  "linear.initiative_update_posted",
  "linear.user_joined",
  "linear.agent_delegated",
  "linear.agent_mentioned",
  "github-webhook",
  "webhook"
];
var ROUTINE_EVENT_FACTS_MAX_CHARS = 16e3;
var TEXT_MAX = 500;
var WORKFLOW_RUN_ID_RE = /^[1-9]\d{0,15}$/;
var FULL_SHA_RE = /^[0-9a-f]{40}$/i;
var GITHUB_URL_RE = /^https:\/\/github\.com\/[^\s\x00-\x1f\x7f]+$/i;
function normalizeGithubUrl(raw) {
  if (typeof raw !== "string") return void 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TEXT_MAX) return void 0;
  return GITHUB_URL_RE.test(trimmed) ? trimmed : void 0;
}
__name(normalizeGithubUrl, "normalizeGithubUrl");
function normalizeWorkflowRunId(raw) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!WORKFLOW_RUN_ID_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === trimmed ? trimmed : null;
}
__name(normalizeWorkflowRunId, "normalizeWorkflowRunId");
function normalizeWorkflowSha(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return FULL_SHA_RE.test(trimmed) ? trimmed : null;
}
__name(normalizeWorkflowSha, "normalizeWorkflowSha");
function workflowRunWaitFact(payload) {
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  if (action !== "completed") return null;
  const run = payload.workflow_run;
  if (!run || typeof run !== "object" || Array.isArray(run)) return null;
  const runObj = run;
  const runId = normalizeWorkflowRunId(runObj.id);
  if (!runId) return null;
  const attemptRaw = runObj.run_attempt;
  const runAttempt = typeof attemptRaw === "number" && Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 1;
  const readStr = /* @__PURE__ */ __name((obj, key) => {
    const value = obj?.[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
  }, "readStr");
  const readObj = /* @__PURE__ */ __name((obj, key) => {
    const value = obj?.[key];
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }, "readObj");
  const workflowObj = readObj(payload, "workflow");
  const repoObj = readObj(payload, "repository") ?? readObj(runObj, "repository");
  const headRepoObj = readObj(runObj, "head_repository");
  const actorObj = readObj(runObj, "triggering_actor") ?? readObj(runObj, "actor");
  const repo = readStr(repoObj, "full_name");
  const headRepo = readStr(headRepoObj, "full_name") ?? null;
  const workflowName = readStr(runObj, "name") ?? readStr(workflowObj, "name") ?? null;
  const workflowPath = readStr(runObj, "path") ?? readStr(workflowObj, "path") ?? null;
  const workflowEvent = readStr(runObj, "event")?.toLowerCase();
  const branch = typeof runObj.head_branch === "string" && runObj.head_branch.trim().length > 0 ? runObj.head_branch.trim() : null;
  const sha = normalizeWorkflowSha(runObj.head_sha) ?? null;
  const conclusion = readStr(runObj, "conclusion")?.toLowerCase() ?? null;
  const htmlUrl = normalizeGithubUrl(runObj.html_url);
  const actor = readStr(actorObj, "login");
  return {
    type: "github.workflow_run_completed",
    eventName: "workflow_run",
    ...repo ? { repo } : {},
    runId,
    runAttempt,
    workflowName,
    workflowPath,
    ...workflowEvent ? { workflowEvent } : {},
    branch,
    sha,
    conclusion,
    headRepo,
    ...actor ? { author: actor } : {},
    ...htmlUrl ? { htmlUrl } : {}
  };
}
__name(workflowRunWaitFact, "workflowRunWaitFact");
function clipRoutineEventFacts(facts, maxChars = ROUTINE_EVENT_FACTS_MAX_CHARS) {
  const short = /* @__PURE__ */ __name((value) => typeof value === "string" ? value.slice(0, TEXT_MAX) : value, "short");
  const list = /* @__PURE__ */ __name((value) => Array.isArray(value) ? value.slice(0, 50).map((entry) => String(entry).slice(0, TEXT_MAX)) : value, "list");
  const out = { ...facts };
  for (const key of ["linearIssueId", "linearIdentifier", "linearState", "eventName", "repo", "runId", "workflowName", "workflowPath", "workflowEvent", "sha", "conclusion", "headRepo", "branch", "targetBranch", "author", "title", "draftState", "project", "team", "assignee", "stateTransition"]) {
    if (key in out) out[key] = short(out[key]);
  }
  for (const key of ["labels", "keywords", "changedFields"]) {
    if (key in out) out[key] = list(out[key]);
  }
  const size = /* @__PURE__ */ __name(() => JSON.stringify(out).length, "size");
  if (size() <= maxChars) return out;
  if (out.webhook && out.webhook.body !== void 0) {
    out.webhook = { ...out.webhook, body: void 0, bodyClipped: true };
    delete out.webhook.body;
    if (size() <= maxChars) return out;
  }
  for (const key of ["body", "summary"]) {
    if (typeof out[key] !== "string" || !out[key]) continue;
    if (key === "body") out.bodyClipped = true;
    for (let over = size() - maxChars; over > 0 && out[key]; over = size() - maxChars) {
      const value = out[key];
      out[key] = value.slice(0, Math.max(0, value.length - over));
    }
    if (size() <= maxChars) return out;
  }
  for (const key of ["webhook", "body", "summary", "keywords", "labels", "changedFields", "title"]) {
    if (size() <= maxChars) break;
    if (key === "webhook" && out.webhook) out.clippedHookId = out.webhook.hookId.slice(0, TEXT_MAX);
    delete out[key];
    if (key === "body") delete out.bodyClipped;
  }
  return out;
}
__name(clipRoutineEventFacts, "clipRoutineEventFacts");

// ../desktop/src/shared/chatEventWait.ts
var CHAT_WAIT_EVENTS = ROUTINE_EVENT_TYPES.filter((type) => type !== "github-webhook" && !type.startsWith("linear.agent_"));

// ../desktop/src/main/services/automations/linearAutomationDispatch.ts
function readString2(source, key) {
  const value = source?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
__name(readString2, "readString");
function readStringArray(source, key) {
  const value = source?.[key];
  if (!Array.isArray(value)) return void 0;
  const out = value.map((entry) => {
    if (typeof entry === "string") return entry.trim();
    if (entry && typeof entry === "object") {
      const rec = entry;
      const name = typeof rec.name === "string" ? rec.name.trim() : null;
      if (name) return name;
    }
    return "";
  }).filter((entry) => entry.length > 0);
  return out.length > 0 ? out : void 0;
}
__name(readStringArray, "readStringArray");
function readNested2(source, key) {
  const value = source?.[key];
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
__name(readNested2, "readNested");
function readLabelIds(source) {
  const value = source?.labelIds;
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === "string");
}
__name(readLabelIds, "readLabelIds");
function buildLabelNameById(data) {
  const map = /* @__PURE__ */ new Map();
  const raw = data?.labels;
  const nodes = Array.isArray(raw) ? raw : Array.isArray(raw?.nodes) ? raw.nodes : [];
  for (const entry of nodes) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry;
    const id2 = typeof rec.id === "string" ? rec.id : null;
    const name = typeof rec.name === "string" ? rec.name.trim() : null;
    if (id2 && name) map.set(id2, name);
  }
  return map;
}
__name(buildLabelNameById, "buildLabelNameById");
function mapLinearActionToTriggerType(action, data, prevData) {
  const currentState = readString2(readNested2(data, "state"), "name") ?? readString2(data, "stateName");
  const previousState = readString2(readNested2(prevData, "state"), "name") ?? readString2(prevData, "stateName");
  if (action === "create") {
    return { triggerType: "linear.issue_created", stateTransition: null, previousState: void 0 };
  }
  const prevAssignee = readString2(prevData, "assigneeId") ?? readString2(readNested2(prevData, "assignee"), "id");
  const curAssignee = readString2(data, "assigneeId") ?? readString2(readNested2(data, "assignee"), "id");
  if (curAssignee && curAssignee !== prevAssignee) {
    return { triggerType: "linear.issue_assigned", stateTransition: null, previousState };
  }
  if (currentState && previousState && currentState !== previousState) {
    return {
      triggerType: "linear.issue_status_changed",
      stateTransition: `${previousState}->${currentState}`,
      previousState
    };
  }
  return { triggerType: "linear.issue_updated", stateTransition: null, previousState };
}
__name(mapLinearActionToTriggerType, "mapLinearActionToTriggerType");
function buildNonIssueDispatches(event) {
  const entity = (event.entityType ?? "").toLowerCase();
  const payload = event.payload ?? null;
  const data = readNested2(payload, "data");
  if (!data) return entity === "issue" ? null : [];
  const created = event.action === "create";
  const user = readNested2(data, "user");
  const authorName = readString2(user, "displayName") ?? readString2(user, "name");
  const clip = /* @__PURE__ */ __name((text3, max = 400) => text3 && text3.length > max ? `${text3.slice(0, max - 1)}\u2026` : text3, "clip");
  if (entity === "comment") {
    if (!created) return [];
    if (!user || readNested2(data, "botActor") || readNested2(payload, "botActor")) return [];
    const issue = readNested2(data, "issue");
    const issueId = readString2(issue, "id") ?? readString2(data, "issueId");
    const body = readString2(data, "body");
    const teamName = readString2(readNested2(issue, "team"), "name");
    const projectName = readString2(readNested2(issue, "project"), "name");
    const labels = readStringArray(issue, "labels") ?? readStringArray(readNested2(issue, "labels"), "nodes");
    return [{
      source: "linear-relay",
      eventKey: event.eventId,
      triggerType: "linear.comment_created",
      eventName: event.action,
      summary: clip(body) ?? event.summary,
      author: authorName ?? null,
      labels,
      rawPayload: payload,
      linear: issueId ? { issue: { id: issueId, title: readString2(issue, "title"), team: teamName, project: projectName, labels } } : null,
      project: projectName ?? null,
      team: teamName ?? null
    }];
  }
  if (entity === "projectupdate" || entity === "initiativeupdate") {
    if (!created) return [];
    const parentKey = entity === "projectupdate" ? "project" : "initiative";
    const parent = readNested2(data, parentKey);
    const parentName = readString2(parent, "name");
    const health = readString2(data, "health");
    const body = readString2(data, "body");
    return [{
      source: "linear-relay",
      eventKey: event.eventId,
      triggerType: entity === "projectupdate" ? "linear.project_update_posted" : "linear.initiative_update_posted",
      eventName: event.action,
      summary: clip([parentName, health ? `(${health})` : null, body].filter(Boolean).join(" \u2014 ")) ?? event.summary,
      author: authorName ?? null,
      rawPayload: payload,
      project: entity === "projectupdate" ? parentName ?? null : null
    }];
  }
  if (entity === "user") {
    if (!created) return [];
    const name = readString2(data, "displayName") ?? readString2(data, "name");
    return [{
      source: "linear-relay",
      eventKey: event.eventId,
      triggerType: "linear.user_joined",
      eventName: event.action,
      summary: name ? `${name} joined the Linear workspace` : "A member joined the Linear workspace",
      author: name ?? null,
      rawPayload: payload
    }];
  }
  return entity === "issue" || entity === "issuelabel" ? null : [];
}
__name(buildNonIssueDispatches, "buildNonIssueDispatches");
function buildLinearAutomationDispatches(event) {
  const nonIssue = buildNonIssueDispatches(event);
  if (nonIssue) return nonIssue;
  if (!event.issueId) return [];
  const payload = event.payload ?? null;
  const data = readNested2(payload, "data");
  const prevData = readNested2(payload, "updatedFrom");
  const mapping = mapLinearActionToTriggerType(event.action ?? null, data, prevData);
  const teamName = readString2(readNested2(data, "team"), "name") ?? readString2(data, "teamName");
  const projectName = readString2(readNested2(data, "project"), "name") ?? readString2(data, "projectName");
  const assigneeName = readString2(readNested2(data, "assignee"), "name") ?? readString2(data, "assigneeName");
  const stateName = readString2(readNested2(data, "state"), "name") ?? readString2(data, "stateName");
  const labels = readStringArray(data, "labels") ?? readStringArray(readNested2(data, "labels"), "nodes");
  const title = readString2(data, "title") ?? void 0;
  const changedFields = prevData ? Object.keys(prevData) : void 0;
  const linearContext = {
    id: event.issueId,
    title,
    team: teamName,
    project: projectName,
    assignee: assigneeName,
    state: stateName,
    previousState: mapping.previousState,
    labels
  };
  const addedLabelNames = (() => {
    if (event.action === "create" || !prevData) return [];
    if (!Array.isArray(prevData.labelIds)) return [];
    const prevIds = new Set(readLabelIds(prevData));
    const currentIds = readLabelIds(data);
    const addedIds = currentIds.filter((id2) => !prevIds.has(id2));
    if (!addedIds.length) return [];
    const nameById = buildLabelNameById(data);
    return addedIds.map((id2) => nameById.get(id2)).filter((name) => typeof name === "string" && name.length > 0);
  })();
  const dispatches = [];
  if (addedLabelNames.length) {
    dispatches.push({
      source: "linear-relay",
      eventKey: `${event.eventId}:labeled:${addedLabelNames.join(",")}`,
      triggerType: "linear.issue_labeled",
      eventName: event.action,
      summary: event.summary,
      // The matchable label set is the *added* names so rules fire once, on add.
      labels: addedLabelNames,
      rawPayload: { ...payload ?? {}, addedLabels: addedLabelNames },
      linear: { issue: linearContext },
      project: projectName ?? null,
      team: teamName ?? null,
      assignee: assigneeName ?? null,
      stateTransition: null,
      changedFields
    });
  }
  const suppressBaseEvent = addedLabelNames.length > 0 && mapping.triggerType === "linear.issue_updated";
  if (!suppressBaseEvent) {
    dispatches.push({
      source: "linear-relay",
      eventKey: event.eventId,
      triggerType: mapping.triggerType,
      eventName: event.action,
      summary: event.summary,
      labels,
      rawPayload: payload,
      linear: { issue: linearContext },
      project: projectName ?? null,
      team: teamName ?? null,
      assignee: assigneeName ?? null,
      stateTransition: mapping.stateTransition,
      changedFields
    });
  }
  return dispatches;
}
__name(buildLinearAutomationDispatches, "buildLinearAutomationDispatches");
function linearWaitFacts(dispatches) {
  const first = dispatches[0];
  if (first?.triggerType.startsWith("linear.issue_") && first.eventName !== "create" && first.eventName !== "update") return [];
  const types = new Set(dispatches.map((d2) => d2.triggerType));
  const data = readNested2(first?.rawPayload, "data");
  const comment = first?.triggerType === "linear.comment_created";
  const issue = comment ? readNested2(data, "issue") : data;
  const teamKey = readString2(readNested2(issue, "team"), "key");
  const number = issue?.number;
  const identifier = readString2(issue, "identifier") ?? readString2(data, "issueIdentifier") ?? (teamKey && typeof number === "number" && Number.isSafeInteger(number) ? `${teamKey}-${number}` : void 0);
  const state = readString2(readNested2(issue, "state"), "name") ?? readString2(issue, "stateName");
  const prev = readNested2(first?.rawPayload, "updatedFrom");
  if (first?.triggerType.startsWith("linear.issue_") && first.eventName === "update" && prev) {
    if (!("assigneeId" in prev || "assignee" in prev)) types.delete("linear.issue_assigned");
    if ("stateId" in prev || "state" in prev || "stateName" in prev) types.add("linear.issue_status_changed");
    if (!types.size) types.add("linear.issue_updated");
  }
  return [...types].map((event) => ({
    event,
    state,
    issue: first?.linear?.issue.id,
    identifier
  }));
}
__name(linearWaitFacts, "linearWaitFacts");

// src/cloudEventWakes.ts
var EVENT_WAKE_HEADER = "x-ade-event-wake-secret";
var EVENT_WAKE_URL = "https://account-directory.internal/cloud/internal/event-wake";
var EVENT_WAKE_TIMEOUT_MS = 1e4;
var EVENT_WAKE_RETRY_DELAYS_MS = [2e3, 6e3];
var EVENT_WAKE_WINDOW_MS = 25e3;
var QUIET_TOPIC_MS = 6e4;
var QUIET_TOPIC_MAX = 5e3;
var quietTopics = /* @__PURE__ */ new Map();
var DIRECTORIES = ["ACCOUNT_DIRECTORY_PRODUCTION", "ACCOUNT_DIRECTORY"];
function isQuiet(key, now) {
  const until = quietTopics.get(key);
  if (until === void 0) return false;
  if (until > now) return true;
  quietTopics.delete(key);
  return false;
}
__name(isQuiet, "isQuiet");
function markQuiet(key, now) {
  if (quietTopics.size >= QUIET_TOPIC_MAX) {
    const oldest = quietTopics.keys().next().value;
    if (oldest !== void 0) quietTopics.delete(oldest);
  }
  quietTopics.set(key, now + QUIET_TOPIC_MS);
}
__name(markQuiet, "markQuiet");
var MAX_FACTS = 4;
function factsBody(facts) {
  if (!facts) return void 0;
  const list = (Array.isArray(facts) ? facts : [facts]).slice(0, MAX_FACTS).map((entry) => clipRoutineEventFacts(entry));
  if (!list.length) return void 0;
  return list.length === 1 ? list[0] : list;
}
__name(factsBody, "factsBody");
async function wakeCloudComputersForTopics(env, entries, now = Date.now()) {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!secret || entries.length === 0) return;
  const calls = [];
  for (const entry of entries) {
    const topic = typeof entry === "string" ? entry : entry.topic;
    const facts = typeof entry === "string" ? void 0 : factsBody(entry.facts);
    const canMatchWait = facts && (Array.isArray(facts) ? facts : [facts]).some((fact) => fact.linearAudience !== "rule" && CHAT_WAIT_EVENTS.some((type) => type === fact.type));
    for (const name of DIRECTORIES) {
      const binding = env[name];
      if (!binding) continue;
      const key = `${name}
${topic}`;
      if (isQuiet(`unavailable:${key}`, now) || !canMatchWait && isQuiet(key, now)) continue;
      const production = name === "ACCOUNT_DIRECTORY_PRODUCTION";
      let lastFailure = null;
      const ask = /* @__PURE__ */ __name(async (timeoutMs) => {
        lastFailure = null;
        const signal = AbortSignal.timeout(timeoutMs);
        try {
          const response = await binding.fetch(EVENT_WAKE_URL, {
            method: "POST",
            headers: { "content-type": "application/json", [EVENT_WAKE_HEADER]: secret },
            body: JSON.stringify(facts ? { topic, facts } : { topic }),
            signal
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => {
            });
            const passing = response.status === 503 ? response.headers.has("retry-after") : response.status >= 500;
            if (response.status === 404 || response.status === 503) markQuiet(passing ? key : `unavailable:${key}`, now);
            console.warn(JSON.stringify({ kind: "cloud_event_wake_refused", directory: name, status: response.status }));
            if (production) {
              if (response.status === 503 && !passing) deliveryFailed("cloud_event_wake", "deliver", "unconfigured", "none");
              else if ([401, 403, 404].includes(response.status)) deliveryFailed("cloud_event_wake", "deliver", "access_refused", "none");
              else if (response.status === 400) deliveryFailed("cloud_event_wake", "deliver", "invalid_request", "none");
              else if (response.status === 503) lastFailure = "unavailable";
            }
            return passing;
          }
          const body = await response.json().catch(() => null);
          if (body?.subscribed === true) quietTopics.delete(key);
          else markQuiet(key, now);
          if (body?.subscribed === true && typeof body.woken === "number" && body.woken > 0) {
            console.log(JSON.stringify({ kind: "cloud_event_wake_sent", directory: name, topicKind: topic.slice(0, topic.indexOf(":")), woken: body.woken }));
          }
          return false;
        } catch (error2) {
          console.warn(JSON.stringify({ kind: "cloud_event_wake_failed", directory: name, error: error2 instanceof Error ? error2.name : "unknown" }));
          if (production && !signal.aborted) lastFailure = "transport";
          return !signal.aborted;
        }
      }, "ask");
      calls.push((async () => {
        const deadline = Date.now() + EVENT_WAKE_WINDOW_MS;
        for (const delay of [...canMatchWait ? EVENT_WAKE_RETRY_DELAYS_MS : [], null]) {
          const failed = await ask(Math.max(1, Math.min(EVENT_WAKE_TIMEOUT_MS, deadline - Date.now())));
          if (!failed) return;
          if (delay === null || Date.now() + delay >= deadline) {
            if (lastFailure) deliveryFailed("cloud_event_wake", "deliver", lastFailure, canMatchWait ? "exhausted" : "none", !canMatchWait);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      })());
    }
  }
  await Promise.all(calls);
}
__name(wakeCloudComputersForTopics, "wakeCloudComputersForTopics");
var isRecordValue = /* @__PURE__ */ __name((value) => Boolean(value) && typeof value === "object" && !Array.isArray(value), "isRecordValue");
var readNested3 = /* @__PURE__ */ __name((source, key) => {
  const value = source?.[key];
  return isRecordValue(value) ? value : null;
}, "readNested");
var readText = /* @__PURE__ */ __name((source, key) => {
  const value = source?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}, "readText");
var readPositiveInt = /* @__PURE__ */ __name((source, key) => {
  const value = source?.[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : void 0;
}, "readPositiveInt");
var readUserLogin = /* @__PURE__ */ __name((source) => readText(readNested3(source, "user"), "login"), "readUserLogin");
var readLogin = /* @__PURE__ */ __name((source) => readText(source, "login") ?? readUserLogin(source), "readLogin");
function labelNames(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => typeof entry === "string" ? entry.trim() : isRecordValue(entry) && typeof entry.name === "string" ? entry.name.trim() : "").filter(Boolean);
}
__name(labelNames, "labelNames");
function githubRepoTopic(fullName) {
  const name = fullName?.trim().toLowerCase();
  return name && /^[a-z0-9](?:[a-z0-9_-]{0,38})\/[a-z0-9._-]{1,100}$/.test(name) ? `github-repo:${name}` : null;
}
__name(githubRepoTopic, "githubRepoTopic");
function rawGithubNumber(githubEvent, payload) {
  const prNumber = readPositiveInt(readNested3(payload, "pull_request"), "number");
  if (prNumber !== void 0) return prNumber;
  const issueNumber = readPositiveInt(readNested3(payload, "issue"), "number");
  if (issueNumber !== void 0) return issueNumber;
  if (githubEvent === "check_run" || githubEvent === "check_suite" || githubEvent === "workflow_run") {
    const container = readNested3(payload, githubEvent);
    const prs = Array.isArray(container?.pull_requests) ? container.pull_requests : [];
    if (prs.length === 1 && isRecordValue(prs[0])) return readPositiveInt(prs[0], "number");
    return void 0;
  }
  return null;
}
__name(rawGithubNumber, "rawGithubNumber");
function githubEventFacts(githubEvent, payload) {
  const repo = readText(readNested3(payload, "repository"), "full_name");
  const rawNumber = rawGithubNumber(githubEvent, payload);
  const raw = {
    type: "github-webhook",
    eventName: githubEvent,
    ...repo ? { repo } : {},
    ...rawNumber !== void 0 ? { number: rawNumber } : {}
  };
  const typed = typedGithubFacts(githubEvent, payload, repo);
  return typed ? [raw, typed] : [raw];
}
__name(githubEventFacts, "githubEventFacts");
function typedGithubFacts(githubEvent, payload, repo) {
  const action = readText(payload, "action") ?? "";
  const sender = readLogin(readNested3(payload, "sender"));
  const base = /* @__PURE__ */ __name((type, item, body, labels, author) => {
    const number = readPositiveInt(item, "number");
    return {
      type,
      eventName: githubEvent,
      ...repo ? { repo } : {},
      ...number !== void 0 ? { number } : {},
      ...author ? { author } : {},
      labels,
      ...readText(item, "title") ? { title: readText(item, "title") } : {},
      body: body ?? ""
    };
  }, "base");
  const numbered = /* @__PURE__ */ __name((item) => readPositiveInt(item, "number") !== void 0 && Boolean(readText(item, "title")), "numbered");
  if (githubEvent === "issues") {
    const issue = readNested3(payload, "issue");
    if (!numbered(issue)) return null;
    const type = action === "opened" ? "github.issue_opened" : action === "edited" ? "github.issue_edited" : action === "closed" ? "github.issue_closed" : action === "labeled" ? "github.issue_labeled" : null;
    if (!type) return null;
    const added = readText(readNested3(payload, "label"), "name");
    const labels = [.../* @__PURE__ */ new Set([...labelNames(issue?.labels), ...added ? [added] : []])];
    return base(type, issue, readText(issue, "body"), labels, readUserLogin(issue) ?? sender);
  }
  if (githubEvent === "issue_comment") {
    if (action && action !== "created") return null;
    const issue = readNested3(payload, "issue");
    if (!numbered(issue)) return null;
    const comment = readNested3(payload, "comment");
    const isPr = Boolean(readNested3(issue, "pull_request"));
    return base(isPr ? "github.pr_commented" : "github.issue_commented", issue, readText(comment, "body"), labelNames(issue?.labels), readUserLogin(issue) ?? readUserLogin(comment) ?? sender);
  }
  if (githubEvent === "pull_request" || githubEvent === "pull_request_review") {
    const pr = readNested3(payload, "pull_request");
    if (!numbered(pr)) return null;
    let type;
    let body;
    if (githubEvent === "pull_request") {
      type = action === "opened" || action === "reopened" ? "github.pr_opened" : action === "closed" && pr?.merged === true ? "github.pr_merged" : action === "closed" ? "github.pr_closed" : ["edited", "synchronize", "ready_for_review", "converted_to_draft", "labeled", "unlabeled"].includes(action) ? "github.pr_updated" : null;
      body = readText(pr, "body");
    } else {
      type = action && action !== "submitted" ? null : "github.pr_review_submitted";
      body = readText(readNested3(payload, "review"), "body");
    }
    if (!type) return null;
    const head = readText(readNested3(pr, "head"), "ref");
    const baseRef = readText(readNested3(pr, "base"), "ref");
    return {
      ...base(type, pr, body, labelNames(pr?.labels), readUserLogin(pr) ?? sender),
      branch: head ?? null,
      targetBranch: baseRef ?? null,
      draftState: pr?.draft === true ? "draft" : "ready"
    };
  }
  if (githubEvent === "workflow_run") {
    const fact = workflowRunWaitFact(payload);
    if (!fact) return null;
    const { htmlUrl: _htmlUrl, ...cloudFacts } = fact;
    return repo && !cloudFacts.repo ? { ...cloudFacts, repo } : cloudFacts;
  }
  return null;
}
__name(typedGithubFacts, "typedGithubFacts");
function linearEventFacts(eventType, action, payload, eventId) {
  const entityType = readText(payload, "type") ?? eventType;
  const recordAction = readText(payload, "action") ?? action;
  const data = readNested3(payload, "data");
  const isIssue = entityType.toLowerCase() === "issue";
  const dispatches = buildLinearAutomationDispatches({
    id: eventId,
    source: "relay",
    deliveryId: eventId,
    eventId,
    entityType,
    action: recordAction,
    issueId: isIssue ? readText(data, "id") ?? readText(data, "issueId") ?? null : null,
    issueIdentifier: null,
    summary: "",
    payload,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  });
  if (!dispatches.length) return [{ type: "linear.unmatched", eventName: recordAction }];
  const waitFacts = linearWaitFacts(dispatches);
  const facts = dispatches.map((dispatch) => ({
    type: dispatch.triggerType,
    linearAudience: waitFacts.some((fact) => fact.event === dispatch.triggerType) ? void 0 : "rule",
    linearIssueId: dispatch.linear?.issue.id,
    linearIdentifier: waitFacts[0]?.identifier,
    linearState: waitFacts[0]?.state,
    ...dispatch.eventName ? { eventName: dispatch.eventName } : {},
    ...dispatch.author ? { author: dispatch.author } : {},
    ...dispatch.labels ? { labels: dispatch.labels } : {},
    ...dispatch.project ? { project: dispatch.project } : {},
    ...dispatch.team ? { team: dispatch.team } : {},
    ...dispatch.assignee ? { assignee: dispatch.assignee } : {},
    ...dispatch.stateTransition !== void 0 ? { stateTransition: dispatch.stateTransition ?? null } : {},
    ...dispatch.changedFields ? { changedFields: dispatch.changedFields } : {}
  }));
  for (const fact of waitFacts) {
    if (!facts.some((entry) => entry.type === fact.event)) {
      facts.push({ ...facts[0], type: fact.event, linearAudience: "wait" });
    }
  }
  return facts;
}
__name(linearEventFacts, "linearEventFacts");
function queryRecord(search) {
  const out = {};
  for (const [key, value] of new URLSearchParams(search.replace(/^\?/, ""))) out[key] = value;
  return out;
}
__name(queryRecord, "queryRecord");
function parseHookBody(text3, contentType) {
  if (!text3.trim()) return {};
  if ((contentType ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) {
    const form = queryRecord(text3);
    if (typeof form.payload === "string") {
      try {
        return JSON.parse(form.payload);
      } catch {
      }
    }
    return form;
  }
  try {
    return JSON.parse(text3);
  } catch {
    return text3;
  }
}
__name(parseHookBody, "parseHookBody");
function customHookFacts(hookId, headers, query, body, encoding) {
  return {
    type: "webhook",
    webhook: {
      hookId: hookId.toLowerCase(),
      headers,
      query: queryRecord(query),
      ...encoding === "utf8" ? { body: parseHookBody(body, headers["content-type"] ?? null) } : { bodyClipped: true }
    }
  };
}
__name(customHookFacts, "customHookFacts");

// src/eventRetention.ts
var DAY_MS = 24 * 60 * 60 * 1e3;
var RETENTION_DAYS = {
  github_events: 2,
  linear_events: 7,
  cursor_events: 7,
  custom_hook_events: 3
};
var PRUNE_BATCH_ROWS = 1e3;
var PRUNE_BATCHES_PER_CRON = 25;
var PRUNE_BATCHES_PER_DELIVERY = 2;
var PRUNE_AFTER_DELIVERY_INTERVAL_MS = 10 * 60 * 1e3;
var FULL_DATABASE_PRUNE_ROWS = 500;
var FULL_DATABASE_BYTES_PER_ROW = 512;
var FULL_DATABASE_PRUNE_INTERVAL_MS = 1e3;
var FULL_DATABASE_ATTEMPTS = 4;
var FULL_DATABASE_WAIT_MS = 400;
function retentionDays(env, table2) {
  const configured = table2 === "github_events" ? Number.parseInt(env.EVENT_RETENTION_DAYS ?? "", 10) : Number.NaN;
  return configured >= 1 ? configured : RETENTION_DAYS[table2];
}
__name(retentionDays, "retentionDays");
function retentionCutoff(env, table2) {
  return new Date(Date.now() - retentionDays(env, table2) * DAY_MS).toISOString();
}
__name(retentionCutoff, "retentionCutoff");
function gitHubHistoryBoundsStatement(env, sequence) {
  return sequence === null ? env.DB.prepare("select min(received_at) as at from github_events") : env.DB.prepare(`select min(received_at) as at, ${pageStartSql("github_events")} as seq from github_events`).bind(sequence, sequence);
}
__name(gitHubHistoryBoundsStatement, "gitHubHistoryBoundsStatement");
function parseGitHubHistoryBounds(env, history) {
  const configured = retentionDays(env, "github_events") * DAY_MS;
  const oldest = history.results[0];
  const age = oldest.at ? Date.now() - Date.parse(oldest.at) : configured;
  const retentionMs = Math.max(0, Math.min(configured, age));
  return {
    after: oldest.seq == null ? null : `seq:${oldest.seq}`,
    retention: { retentionMs, retentionDays: Math.max(1, retentionMs / DAY_MS) }
  };
}
__name(parseGitHubHistoryBounds, "parseGitHubHistoryBounds");
async function readGitHubPageWithHistory(env, page, sequence) {
  const bounds = gitHubHistoryBoundsStatement(env, sequence);
  const [events, history] = await env.DB.batch([page, bounds]);
  const parsed = parseGitHubHistoryBounds(env, history);
  return {
    rows: events.results,
    after: parsed.after,
    retention: parsed.retention
  };
}
__name(readGitHubPageWithHistory, "readGitHubPageWithHistory");
async function deleteOldestRows(db, table2, cutoff, limit) {
  const keepNewest = table2 === "custom_hook_events" ? "" : `and rowid <> (select max(rowid) from ${table2})`;
  const result = await db.prepare(`
      delete from ${table2}
       where rowid in (
         select rowid from ${table2}
          where received_at < ? ${keepNewest}
          order by received_at
          limit ?
       )
    `).bind(cutoff, limit).run();
  return result.meta?.changes ?? 0;
}
__name(deleteOldestRows, "deleteOldestRows");
async function pruneExpiredEvents(env, table2, maxBatches) {
  const cutoff = retentionCutoff(env, table2);
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const changes = await deleteOldestRows(env.DB, table2, cutoff, PRUNE_BATCH_ROWS);
    deleted += changes;
    if (changes < PRUNE_BATCH_ROWS) break;
  }
  return deleted;
}
__name(pruneExpiredEvents, "pruneExpiredEvents");
async function pruneEventsAfterDelivery(env, table2) {
  if (!claimPeriodicRun(env.DB, `prune-${table2}`, PRUNE_AFTER_DELIVERY_INTERVAL_MS)) return false;
  await pruneExpiredEvents(env, table2, PRUNE_BATCHES_PER_DELIVERY);
  return true;
}
__name(pruneEventsAfterDelivery, "pruneEventsAfterDelivery");
async function pruneAllExpiredEvents(env) {
  const deleted = {};
  let failure = null;
  for (const table2 of Object.keys(RETENTION_DAYS)) {
    try {
      const count = await pruneExpiredEvents(env, table2, PRUNE_BATCHES_PER_CRON);
      if (count > 0) deleted[table2] = count;
    } catch (error2) {
      console.error(JSON.stringify({ kind: "event_retention_failed", table: table2, error: error2 instanceof Error ? error2.message : String(error2) }));
      failure ??= error2;
    }
  }
  if (Object.keys(deleted).length > 0) console.log(JSON.stringify({ kind: "event_retention_ran", deleted }));
  if (failure) throw failure;
}
__name(pruneAllExpiredEvents, "pruneAllExpiredEvents");
function isDatabaseFull(error2) {
  let current = error2;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (/Exceeded maximum DB size/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}
__name(isDatabaseFull, "isDatabaseFull");
async function insertGitHubEvent(env, insert, payloadJson) {
  let pruned = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await insert.run();
    } catch (error2) {
      if (!isDatabaseFull(error2) || attempt >= FULL_DATABASE_ATTEMPTS) throw error2;
      if (!pruned && claimPeriodicRun(env.DB, "make-room", FULL_DATABASE_PRUNE_INTERVAL_MS)) {
        pruned = true;
        console.warn(JSON.stringify({ kind: "relay_database_full" }));
        captureMessage("relay_database_full", { level: "error" });
        const rowsForPayload = Math.ceil(encoder2.encode(payloadJson).byteLength / FULL_DATABASE_BYTES_PER_ROW);
        const rows = Math.min(PRUNE_BATCH_ROWS, Math.max(FULL_DATABASE_PRUNE_ROWS, rowsForPayload));
        await deleteOldestRows(env.DB, "github_events", (/* @__PURE__ */ new Date()).toISOString(), rows);
      } else {
        await new Promise((resolve) => setTimeout(resolve, FULL_DATABASE_WAIT_MS * attempt));
      }
    }
  }
}
__name(insertGitHubEvent, "insertGitHubEvent");

// src/inboundEmail.ts
var MAX_EMAIL_TEXT_CHARS = 2e4;
function parseHookEmailAddress(address, domain) {
  const trimmed = address.trim().replace(/^<|>$/g, "").toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  if (trimmed.slice(at + 1) !== domain.trim().toLowerCase()) return null;
  const local = trimmed.slice(0, at);
  const dot = local.indexOf(".");
  if (dot <= 0) return null;
  const hookId = local.slice(0, dot);
  const token = local.slice(dot + 1);
  if (!/^wh-[0-9a-f]{18}$/.test(hookId) || !/^[0-9a-f]{32,64}$/.test(token)) return null;
  return { hookId, token };
}
__name(parseHookEmailAddress, "parseHookEmailAddress");
function bytesToBinary(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 32768) {
    out += String.fromCharCode(...bytes.subarray(index, index + 32768));
  }
  return out;
}
__name(bytesToBinary, "bytesToBinary");
function binaryToBytes(text3) {
  const out = new Uint8Array(text3.length);
  for (let index = 0; index < text3.length; index += 1) out[index] = text3.charCodeAt(index) & 255;
  return out;
}
__name(binaryToBytes, "binaryToBytes");
function trimAscii(text3) {
  const blank = /* @__PURE__ */ __name((code) => code === 32 || code === 9, "blank");
  let start = 0;
  let end = text3.length;
  while (start < end && blank(text3.charCodeAt(start))) start += 1;
  while (end > start && blank(text3.charCodeAt(end - 1))) end -= 1;
  return text3.slice(start, end);
}
__name(trimAscii, "trimAscii");
function multipartChunks(body, boundary) {
  const delimiter = `--${boundary}`;
  const chunks = [];
  let current = null;
  for (const line of body.split("\n")) {
    if (line.startsWith(delimiter)) {
      const rest = trimAscii(line.slice(delimiter.length));
      if (rest === "" || rest === "--") {
        if (current) chunks.push(current.join("\n"));
        if (rest === "--") return chunks;
        current = [];
        continue;
      }
    }
    current?.push(line);
  }
  if (current) chunks.push(current.join("\n"));
  return chunks;
}
__name(multipartChunks, "multipartChunks");
function splitHeaders(raw) {
  const normalized = raw.replace(/\r\n/g, "\n");
  const end = normalized.indexOf("\n\n");
  const head = end >= 0 ? normalized.slice(0, end) : normalized;
  const body = end >= 0 ? normalized.slice(end + 2) : "";
  const headers = /* @__PURE__ */ new Map();
  let current = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (current) headers.set(current, `${headers.get(current) ?? ""} ${trimAscii(line)}`);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      current = null;
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (headers.has(name)) {
      current = null;
      continue;
    }
    current = name;
    headers.set(name, trimAscii(line.slice(colon + 1)));
  }
  return { headers, body };
}
__name(splitHeaders, "splitHeaders");
function headerParam(value, name) {
  const match = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i").exec(value);
  return match ? match[1] ?? match[2] ?? null : null;
}
__name(headerParam, "headerParam");
function decodeBytes(bytes, charset) {
  try {
    return new TextDecoder(charset?.trim() || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
__name(decodeBytes, "decodeBytes");
function base64Bytes(text3) {
  const clean = text3.replace(/[^A-Za-z0-9+/=]/g, "");
  try {
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
    return out;
  } catch {
    return new TextEncoder().encode(text3);
  }
}
__name(base64Bytes, "base64Bytes");
function quotedPrintableBytes(text3, underscoreIsSpace = false) {
  const source = text3.replace(/=\r?\n/g, "");
  const out = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(source.slice(index + 1, index + 3))) {
      out.push(Number.parseInt(source.slice(index + 1, index + 3), 16));
      index += 2;
    } else if (underscoreIsSpace && char === "_") {
      out.push(32);
    } else {
      out.push(char.charCodeAt(0) & 255);
    }
  }
  return new Uint8Array(out);
}
__name(quotedPrintableBytes, "quotedPrintableBytes");
function decodeEncodedWords(value) {
  return value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset, encoding, data) => decodeBytes(encoding.toUpperCase() === "B" ? base64Bytes(data) : quotedPrintableBytes(data, true), charset));
}
__name(decodeEncodedWords, "decodeEncodedWords");
function decodePartBody(part) {
  const transfer = (part.headers.get("content-transfer-encoding") ?? "").trim().toLowerCase();
  const charset = headerParam(part.headers.get("content-type") ?? "", "charset");
  if (transfer === "base64") return decodeBytes(base64Bytes(part.body), charset);
  if (transfer === "quoted-printable") return decodeBytes(quotedPrintableBytes(part.body), charset);
  return decodeBytes(binaryToBytes(part.body), charset);
}
__name(decodePartBody, "decodePartBody");
var BLOCK_END_TAGS = /* @__PURE__ */ new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);
function htmlToText(html) {
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let out = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, open);
    const close2 = html.indexOf(">", open + 1);
    if (close2 < 0) {
      out += html.slice(open);
      break;
    }
    const name = /^\/?([a-z0-9]+)/.exec(lower.slice(open + 1, Math.min(close2, open + 12)))?.[1] ?? "";
    const closing = lower[open + 1] === "/";
    at = close2 + 1;
    if (!closing && (name === "script" || name === "style")) {
      const end = lower.indexOf(`</${name}`, at);
      if (end < 0) break;
      const endClose = html.indexOf(">", end);
      at = endClose < 0 ? html.length : endClose + 1;
      continue;
    }
    if (name === "br" || closing && BLOCK_END_TAGS.has(name)) out += "\n";
  }
  return out.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
__name(htmlToText, "htmlToText");
function partText(part, depth = 0) {
  const type = (part.headers.get("content-type") ?? "text/plain").toLowerCase();
  const disposition = (part.headers.get("content-disposition") ?? "").toLowerCase();
  if (disposition.startsWith("attachment")) return { plain: null, html: null };
  if (type.startsWith("multipart/") && depth < 4) {
    const boundary = headerParam(part.headers.get("content-type") ?? "", "boundary");
    if (!boundary) return { plain: null, html: null };
    let plain = null;
    let html = null;
    for (const chunk2 of multipartChunks(part.body, boundary)) {
      const child = partText(splitHeaders(chunk2), depth + 1);
      plain ??= child.plain;
      html ??= child.html;
      if (plain) break;
    }
    return { plain, html };
  }
  if (type.startsWith("text/html")) return { plain: null, html: decodePartBody(part) };
  if (type.startsWith("text/plain")) return { plain: decodePartBody(part), html: null };
  return { plain: null, html: null };
}
__name(partText, "partText");
function parseInboundEmail(raw, envelope) {
  const message2 = splitHeaders(raw);
  const header = /* @__PURE__ */ __name((name) => {
    const value = message2.headers.get(name);
    return value ? decodeEncodedWords(decodeBytes(binaryToBytes(value), "utf-8")).trim() : null;
  }, "header");
  const found = partText(message2);
  const body = (found.plain ?? (found.html != null ? htmlToText(found.html) : "")).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const textTruncated = body.length > MAX_EMAIL_TEXT_CHARS;
  return {
    from: header("from") ?? envelope.from,
    to: envelope.to,
    subject: header("subject") ?? "",
    date: header("date"),
    messageId: header("message-id"),
    text: textTruncated ? `${body.slice(0, MAX_EMAIL_TEXT_CHARS)}
[\u2026cut]` : body,
    textTruncated
  };
}
__name(parseInboundEmail, "parseInboundEmail");

// src/ipRateLimit.ts
var WINDOW_MS = 6e4;
var KNOWN_TARGET_TTL_MS = 15 * 6e4;
var MAX_TRACKED_KEYS = 4096;
var MAX_DISTINCT_PER_ENTRY = 64;
var hitBuckets = /* @__PURE__ */ new Map();
var distinctFailBuckets = /* @__PURE__ */ new Map();
var knownTargets = /* @__PURE__ */ new Map();
var resetHooks = /* @__PURE__ */ new Set();
function registerWebhookRateLimitReset(fn2) {
  resetHooks.add(fn2);
}
__name(registerWebhookRateLimitReset, "registerWebhookRateLimitReset");
function markWebhookKnownTarget(bucket, target, now = Date.now()) {
  const key = `${bucket}:${target}`;
  if (knownTargets.has(key)) knownTargets.delete(key);
  if (knownTargets.size >= MAX_TRACKED_KEYS) {
    for (const [k, exp] of knownTargets) {
      if (now >= exp) knownTargets.delete(k);
    }
    if (knownTargets.size >= MAX_TRACKED_KEYS) {
      const oldest = knownTargets.keys().next();
      if (!oldest.done) knownTargets.delete(oldest.value);
    }
  }
  knownTargets.set(key, now + KNOWN_TARGET_TTL_MS);
}
__name(markWebhookKnownTarget, "markWebhookKnownTarget");
function isWebhookKnownTarget(bucket, target, now = Date.now()) {
  const key = `${bucket}:${target}`;
  const exp = knownTargets.get(key);
  if (exp == null) return false;
  if (now >= exp) {
    knownTargets.delete(key);
    return false;
  }
  return true;
}
__name(isWebhookKnownTarget, "isWebhookKnownTarget");
function normalizedClientIp(request) {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip ? quotaAddress(ip) : null;
}
__name(normalizedClientIp, "normalizedClientIp");
function sweepExpired(map, now) {
  for (const [key, entry] of map) {
    if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
      map.delete(key);
    }
  }
}
__name(sweepExpired, "sweepExpired");
function readHitWindow(key, now) {
  const entry = hitBuckets.get(key);
  if (!entry) return null;
  if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    hitBuckets.delete(key);
    return null;
  }
  return entry;
}
__name(readHitWindow, "readHitWindow");
function bumpHitWindow(key, now) {
  let entry = readHitWindow(key, now);
  if (!entry) {
    if (hitBuckets.size >= MAX_TRACKED_KEYS) {
      sweepExpired(hitBuckets, now);
      if (hitBuckets.size >= MAX_TRACKED_KEYS) {
        const oldest = hitBuckets.keys().next();
        if (!oldest.done) hitBuckets.delete(oldest.value);
      }
    }
    entry = { windowStart: now, count: 0 };
    hitBuckets.set(key, entry);
  }
  entry.count += 1;
  return entry.count;
}
__name(bumpHitWindow, "bumpHitWindow");
function admitWebhookByKey(request, bucket, target, limitPerMin, now = Date.now()) {
  const ip = normalizedClientIp(request);
  if (!ip) return true;
  const key = `${bucket}:${ip}:${target}`;
  const entry = readHitWindow(key, now);
  if (entry && entry.count >= limitPerMin) return false;
  bumpHitWindow(key, now);
  return true;
}
__name(admitWebhookByKey, "admitWebhookByKey");
function isWebhookTargetThrottled(request, bucket, target, limitPerMin, now = Date.now()) {
  const ip = normalizedClientIp(request);
  if (!ip) return false;
  const entry = readHitWindow(`${bucket}:${ip}:${target}`, now);
  return entry != null && entry.count >= limitPerMin;
}
__name(isWebhookTargetThrottled, "isWebhookTargetThrottled");
function noteWebhookTargetFailure(request, bucket, target, now = Date.now()) {
  const ip = normalizedClientIp(request);
  if (!ip) return;
  bumpHitWindow(`${bucket}:${ip}:${target}`, now);
}
__name(noteWebhookTargetFailure, "noteWebhookTargetFailure");
function isWebhookDistinctTargetsThrottled(request, bucket, maxDistinctPerMin, now = Date.now()) {
  const ip = normalizedClientIp(request);
  if (!ip) return false;
  const key = `${bucket}:${ip}`;
  const entry = distinctFailBuckets.get(key);
  if (!entry) return false;
  if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    distinctFailBuckets.delete(key);
    return false;
  }
  return entry.targets.size >= maxDistinctPerMin;
}
__name(isWebhookDistinctTargetsThrottled, "isWebhookDistinctTargetsThrottled");
function noteWebhookDistinctTargetFailure(request, bucket, target, now = Date.now()) {
  const ip = normalizedClientIp(request);
  if (!ip) return;
  const key = `${bucket}:${ip}`;
  let entry = distinctFailBuckets.get(key);
  if (!entry || now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    if (entry) distinctFailBuckets.delete(key);
    if (distinctFailBuckets.size >= MAX_TRACKED_KEYS) {
      sweepExpired(distinctFailBuckets, now);
      if (distinctFailBuckets.size >= MAX_TRACKED_KEYS) {
        const oldest = distinctFailBuckets.keys().next();
        if (!oldest.done) distinctFailBuckets.delete(oldest.value);
      }
    }
    entry = { windowStart: now, targets: /* @__PURE__ */ new Set() };
    distinctFailBuckets.set(key, entry);
  }
  if (entry.targets.size < MAX_DISTINCT_PER_ENTRY) {
    entry.targets.add(target);
  }
}
__name(noteWebhookDistinctTargetFailure, "noteWebhookDistinctTargetFailure");

// src/customHooks.ts
var MAX_CUSTOM_HOOK_BODY_BYTES = 1024 * 1024;
var MAX_CUSTOM_HOOK_REGISTRATION_BYTES = 8 * 1024;
var MAX_HELD_REQUESTS_PER_HOOK = 200;
var MAX_HELD_BYTES_PER_HOOK = 16 * 1024 * 1024;
var MAX_HELD_BYTES_PER_ACCOUNT = 64 * 1024 * 1024;
var INLINE_EXPIRED_SWEEP_LIMIT = 500;
var UTF8_ENCODER = new TextEncoder();
var MAX_HOOKS_PER_ACCOUNT = 100;
var MIN_HOOK_TOKEN_LENGTH = 32;
var MAX_HOOK_TOKEN_LENGTH = 128;
var HOOK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{7,63}$/;
var CUSTOM_HOOK_PER_HOOK_IP_LIMIT_PER_MIN = 300;
var CUSTOM_HOOK_NOTFOUND_PER_HOOK_LIMIT_PER_MIN = 30;
var CUSTOM_HOOK_NOTFOUND_DISTINCT_IDS_PER_MIN = 30;
var ACCEPTED_METHODS = /* @__PURE__ */ new Set(["GET", "POST", "PUT", "PATCH"]);
var DROPPED_HEADER_PREFIXES = ["cf-", "x-forwarded-", "proxy-"];
var DROPPED_HEADERS = /* @__PURE__ */ new Set([
  "connection",
  "cookie",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-real-ip",
  "true-client-ip",
  "cdn-loop"
]);
var HOOK_FORWARD_DIRECTORIES = {
  "https://ade-account-directory-production.arulsharma1028.workers.dev": "ACCOUNT_DIRECTORY_PRODUCTION",
  "https://ade-account-directory.arulsharma1028.workers.dev": "ACCOUNT_DIRECTORY"
};
var HOOK_FORWARD_ORIGINS = Object.keys(HOOK_FORWARD_DIRECTORIES);
var HOOK_FORWARD_PATH = /^\/cloud\/automations\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\/deliveries\/[A-Za-z0-9_-]{1,200}$/;
var HOOK_FORWARD_TIMEOUT_MS = 25e3;
var HOOK_FORWARDS_PER_PASS = 10;
var HOOK_FORWARD_RETRY_HOOKS = 20;
var FORWARD_HEADERS = { hookId: "x-ade-hook-id", timestamp: "x-ade-hook-timestamp", signature: "x-ade-hook-signature" };
function forwardTarget(env, raw) {
  if (typeof raw !== "string" || raw.length > 400) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const extra = (env.HOOK_FORWARD_ORIGINS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password) return null;
  if (![...HOOK_FORWARD_ORIGINS, ...extra].includes(url.origin) || !HOOK_FORWARD_PATH.test(url.pathname)) return null;
  return url.toString();
}
__name(forwardTarget, "forwardTarget");
async function hmacHex(keyHex, message2) {
  const key = new Uint8Array(keyHex.length / 2);
  for (let index = 0; index < key.length; index += 1) key[index] = parseInt(keyHex.slice(index * 2, index * 2 + 2), 16);
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(message2));
  return toHex(signature);
}
__name(hmacHex, "hmacHex");
function forwardSender(env, forwardUrl) {
  const name = HOOK_FORWARD_DIRECTORIES[new URL(forwardUrl).origin];
  const binding = name ? env[name] : void 0;
  return binding ? binding.fetch.bind(binding) : fetch;
}
__name(forwardSender, "forwardSender");
async function refusalCode(response) {
  const body = await response.json().catch(() => null);
  return typeof body?.error?.code === "string" ? body.error.code : null;
}
__name(refusalCode, "refusalCode");
async function forwardOne(env, hook, row, retry) {
  const body = JSON.stringify(hookRowToEvent(row));
  const timestamp = String(Date.now());
  let productionRetry = false;
  let accepted = false;
  try {
    productionRetry = retry && HOOK_FORWARD_DIRECTORIES[new URL(hook.forward_url).origin] === "ACCOUNT_DIRECTORY_PRODUCTION";
    const send2 = forwardSender(env, hook.forward_url);
    const response = await send2(hook.forward_url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [FORWARD_HEADERS.hookId]: hook.hook_id,
        [FORWARD_HEADERS.timestamp]: timestamp,
        [FORWARD_HEADERS.signature]: await hmacHex(hook.forward_secret, `${timestamp}.${body}`)
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(HOOK_FORWARD_TIMEOUT_MS)
    });
    accepted = response.ok || response.status === 400 || response.status === 413;
    const code = response.status === 401 ? await refusalCode(response) : null;
    await response.body?.cancel().catch(() => {
    });
    if (response.status >= 200 && response.status < 300) {
      await env.DB.prepare("delete from custom_hook_events where event_id = ? and hook_id = ?").bind(row.event_id, hook.hook_id).run();
      return "sent";
    }
    if (response.status === 410) return "gone";
    if (response.status === 401 && code === "signature_refused") {
      console.warn(JSON.stringify({ kind: "hook_forward_key_refused", status: response.status }));
      if (productionRetry) deliveryFailed("hook_forward", "deliver", "signature_refused", "held");
      return "skipped";
    }
    if (response.status === 400 || response.status === 413) {
      await env.DB.prepare("delete from custom_hook_events where event_id = ? and hook_id = ?").bind(row.event_id, hook.hook_id).run();
      const fields = { kind: "hook_forward_dropped", status: response.status, code };
      console.warn(JSON.stringify(fields));
      captureMessage("hook_forward_dropped", { level: "warning", extra: fields });
      return "dropped";
    }
    if (productionRetry && response.status === 503) {
      const transient = response.headers.has("retry-after");
      deliveryFailed("hook_forward", "deliver", transient ? "unavailable" : "unconfigured", "held", transient);
    }
    console.warn(JSON.stringify({ kind: "hook_forward_refused", status: response.status, code }));
    return "later";
  } catch (error2) {
    if (productionRetry) deliveryFailed("hook_forward", accepted ? "cleanup" : "deliver", accepted ? "database" : "transport", "held", true);
    console.warn(JSON.stringify({ kind: "hook_forward_failed", error: error2 instanceof Error ? error2.name : "unknown" }));
    return "later";
  }
}
__name(forwardOne, "forwardOne");
async function forwardHeld(env, hook, retry = false) {
  if (!hook.forward_url || !hook.forward_secret) return;
  const rows = (await env.DB.prepare(`
      select seq as event_seq, event_id, hook_id, method, query, headers_json, body, body_encoding, received_at
        from custom_hook_events where hook_id = ? and received_at >= ? order by seq asc limit ?
    `).bind(hook.hook_id, retentionCutoff(env, "custom_hook_events"), HOOK_FORWARDS_PER_PASS).all()).results ?? [];
  for (const row of rows) {
    const outcome = await forwardOne(env, { hook_id: hook.hook_id, forward_url: hook.forward_url, forward_secret: hook.forward_secret }, row, retry);
    if (outcome === "later") return;
    if (outcome === "gone") {
      const cleared = await env.DB.prepare("update custom_hooks set forward_url = null, forward_secret = null where hook_id = ? and forward_url = ?").bind(hook.hook_id, hook.forward_url).run();
      console.warn(JSON.stringify({ kind: "hook_forward_gone", origin: new URL(hook.forward_url).origin, cleared: (cleared.meta?.changes ?? 0) > 0 }));
      await notifyLinearTopic(env, hookTopic(hook.account_id), { t: "hook_delivery" });
      return;
    }
  }
}
__name(forwardHeld, "forwardHeld");
async function retryHookForwards(env) {
  const hooks = (await env.DB.prepare(`
      select hook_id, account_id, token_hash, forward_url, forward_secret from custom_hooks h
       where forward_url is not null and exists (select 1 from custom_hook_events e where e.hook_id = h.hook_id)
       limit ?
    `).bind(HOOK_FORWARD_RETRY_HOOKS).all()).results ?? [];
  for (const hook of hooks) await forwardHeld(env, hook, true);
}
__name(retryHookForwards, "retryHookForwards");
async function handleCustomHookForward(request, env, ctx) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  if (contentLengthExceedsLimit(request.headers, MAX_CUSTOM_HOOK_REGISTRATION_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const bodyBytes = await readBodyWithinLimit(request, MAX_CUSTOM_HOOK_REGISTRATION_BYTES);
  if (!bodyBytes) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  let payload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const hookId = readString(payload, "hookId");
  if (!HOOK_ID_PATTERN.test(hookId)) return json2({ ok: false, error: "hookId is invalid" }, { status: 400 });
  const hook = await env.DB.prepare("select hook_id, account_id, token_hash, forward_url, forward_secret from custom_hooks where hook_id = ? and account_id = ? limit 1").bind(hookId, accountId).first();
  if (!hook) return json2({ ok: false, error: "not_found" }, { status: 404 });
  const forward = payload.forward;
  if (forward === null) {
    await env.DB.prepare("update custom_hooks set forward_url = null, forward_secret = null, updated_at = ? where hook_id = ? and account_id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), hookId, accountId).run();
    await runAfterResponse(ctx, () => notifyLinearTopic(env, hookTopic(accountId), { t: "hook_delivery" }));
    return json2({ ok: true, forwarding: false });
  }
  const target = isRecord(forward) ? forwardTarget(env, forward.url) : null;
  const secret = isRecord(forward) && typeof forward.secret === "string" && /^[0-9a-f]{64}$/.test(forward.secret) ? forward.secret : null;
  if (!target || !secret) return json2({ ok: false, error: "forward is invalid" }, { status: 400 });
  await env.DB.prepare("update custom_hooks set forward_url = ?, forward_secret = ?, updated_at = ? where hook_id = ? and account_id = ?").bind(target, secret, (/* @__PURE__ */ new Date()).toISOString(), hookId, accountId).run();
  await runAfterResponse(ctx, () => forwardHeld(env, { ...hook, forward_url: target, forward_secret: secret }));
  return json2({ ok: true, forwarding: true });
}
__name(handleCustomHookForward, "handleCustomHookForward");
function hookTopic(accountId) {
  return `hooks-account:${accountId}`;
}
__name(hookTopic, "hookTopic");
function routeCustomHookDelivery(pathname) {
  const match = /^\/hooks\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return { hookId: decodeURIComponent(match[1]), token: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}
__name(routeCustomHookDelivery, "routeCustomHookDelivery");
function keepHeader(name) {
  const lower = name.toLowerCase();
  if (DROPPED_HEADERS.has(lower)) return false;
  return !DROPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
__name(keepHeader, "keepHeader");
function decodeBody(bytes) {
  try {
    return { body: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf8" };
  } catch {
    return { body: base64Encode(bytes), encoding: "base64" };
  }
}
__name(decodeBody, "decodeBody");
async function handleCustomHookDelivery(request, env, route, ctx) {
  if (!ACCEPTED_METHODS.has(request.method)) return text2("not found", 404);
  const knownHook = isWebhookKnownTarget("hooks:id", route.hookId);
  if (!knownHook && isWebhookDistinctTargetsThrottled(request, "hooks:notfound-ids", CUSTOM_HOOK_NOTFOUND_DISTINCT_IDS_PER_MIN) || isWebhookTargetThrottled(request, "hooks:notfound", route.hookId, CUSTOM_HOOK_NOTFOUND_PER_HOOK_LIMIT_PER_MIN) || !admitWebhookByKey(request, "hooks:id", route.hookId, CUSTOM_HOOK_PER_HOOK_IP_LIMIT_PER_MIN)) {
    return json2({ ok: false, error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
  }
  const notFound = /* @__PURE__ */ __name(() => {
    noteWebhookTargetFailure(request, "hooks:notfound", route.hookId);
    noteWebhookDistinctTargetFailure(request, "hooks:notfound-ids", route.hookId);
    return json2({ ok: false, error: "not_found" }, { status: 404 });
  }, "notFound");
  const hook = await findHookByToken(env, route);
  if (!hook) return notFound();
  markWebhookKnownTarget("hooks:id", route.hookId);
  if (contentLengthExceedsLimit(request.headers, MAX_CUSTOM_HOOK_BODY_BYTES)) {
    return json2({ ok: false, error: "payload_too_large" }, { status: 413 });
  }
  const bytes = await readBodyWithinLimit(request, MAX_CUSTOM_HOOK_BODY_BYTES);
  if (!bytes) {
    return json2({ ok: false, error: "payload_too_large" }, { status: 413 });
  }
  const headers = {};
  request.headers.forEach((value, name) => {
    if (keepHeader(name)) headers[name.toLowerCase()] = value;
  });
  const held = await holdHookDelivery(env, hook, {
    method: request.method,
    query: new URL(request.url).search.replace(/^\?/, ""),
    headers,
    bytes
  }, ctx);
  if (!held.ok) return json2({ ok: false, error: "inbox_full" }, { status: 503, headers: { "retry-after": "300" } });
  return json2({ ok: true, queued: true, deliveryId: held.eventId }, { status: 202 });
}
__name(handleCustomHookDelivery, "handleCustomHookDelivery");
async function findHookByToken(env, route) {
  if (!HOOK_ID_PATTERN.test(route.hookId) || route.token.length < MIN_HOOK_TOKEN_LENGTH) return null;
  const hook = await env.DB.prepare("select hook_id, account_id, token_hash, forward_url, forward_secret from custom_hooks where hook_id = ? limit 1").bind(route.hookId).first();
  const presentedHash = await sha256Hex(route.token);
  return hook && constantTimeEqual(presentedHash, hook.token_hash) ? hook : null;
}
__name(findHookByToken, "findHookByToken");
async function holdHookDelivery(env, hook, delivery, ctx) {
  const { headers, query } = delivery;
  const { body, encoding } = decodeBody(delivery.bytes);
  const eventId = crypto.randomUUID();
  const receivedAt = (/* @__PURE__ */ new Date()).toISOString();
  const headersJson = JSON.stringify(headers);
  const bodyBytes = encoding === "utf8" ? delivery.bytes.byteLength : body.length;
  const payloadBytes = bodyBytes + UTF8_ENCODER.encode(headersJson).byteLength + UTF8_ENCODER.encode(query).byteLength;
  const tryInsert = /* @__PURE__ */ __name(() => env.DB.prepare(`
    insert into custom_hook_events(event_id, hook_id, account_id, method, query, headers_json, body, body_encoding, received_at, payload_bytes)
    select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
    where (select count(*) from custom_hook_events where hook_id = ?2) < ?11
      and (select coalesce(sum(payload_bytes), 0) from custom_hook_events where hook_id = ?2) + ?10 <= ?12
      and (select coalesce(sum(payload_bytes), 0) from custom_hook_events where account_id = ?3) + ?10 <= ?13
  `).bind(
    eventId,
    hook.hook_id,
    hook.account_id,
    delivery.method,
    query,
    headersJson,
    body,
    encoding,
    receivedAt,
    payloadBytes,
    MAX_HELD_REQUESTS_PER_HOOK,
    MAX_HELD_BYTES_PER_HOOK,
    MAX_HELD_BYTES_PER_ACCOUNT
  ).run(), "tryInsert");
  let inserted = await tryInsert();
  if ((inserted.meta?.changes ?? 0) === 0) {
    const deleted = await env.DB.prepare(`
        delete from custom_hook_events
        where seq in (
          select seq from custom_hook_events
          where account_id = ? and received_at < ?
          order by received_at asc
          limit ?
        )
      `).bind(hook.account_id, retentionCutoff(env, "custom_hook_events"), INLINE_EXPIRED_SWEEP_LIMIT).run();
    if ((deleted.meta?.changes ?? 0) > 0) {
      inserted = await tryInsert();
    }
  }
  if ((inserted.meta?.changes ?? 0) !== 1) return { ok: false };
  await runAfterResponse(ctx, async () => {
    await Promise.all([
      // A forwarded hook's deliveries go to ADE Cloud; its machines aren't woken for them.
      hook.forward_url ? forwardHeld(env, hook) : notifyLinearTopic(env, hookTopic(hook.account_id), { t: "hook_delivery" }),
      // A resting cloud computer of the account holds no socket: the account directory wakes it.
      // Its facts go with it, so only a computer whose routines want this hook's request wakes.
      hook.forward_url ? Promise.resolve() : wakeCloudComputersForTopics(env, [
        { topic: hookTopic(hook.account_id), facts: customHookFacts(hook.hook_id, headers, query, body, encoding) }
      ]),
      pruneEventsAfterDelivery(env, "custom_hook_events")
    ]);
  });
  return { ok: true, eventId };
}
__name(holdHookDelivery, "holdHookDelivery");
function handleInboundEmailDomain(request, env) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  return json2({ ok: true, domain: env.INBOUND_EMAIL_DOMAIN?.trim().toLowerCase() || null });
}
__name(handleInboundEmailDomain, "handleInboundEmailDomain");
var InboundMailboxFullError = class extends Error {
  static {
    __name(this, "InboundMailboxFullError");
  }
  constructor() {
    super("This address is holding as much mail as it can. Try again later.");
    this.name = "InboundMailboxFullError";
  }
};
async function handleCustomHookEmail(message2, env, ctx) {
  const domain = env.INBOUND_EMAIL_DOMAIN?.trim();
  if (!domain) {
    message2.setReject("This address does not take mail.");
    return;
  }
  const route = parseHookEmailAddress(message2.to, domain);
  const hook = route ? await findHookByToken(env, route) : null;
  if (!hook) {
    message2.setReject("Unknown address.");
    return;
  }
  if (message2.rawSize > MAX_CUSTOM_HOOK_BODY_BYTES) {
    message2.setReject("Message too large (1 MB limit).");
    return;
  }
  const raw = bytesToBinary(new Uint8Array(await new Response(message2.raw).arrayBuffer()));
  const email = parseInboundEmail(raw, { from: message2.from, to: message2.to });
  const body = JSON.stringify({
    from: email.from,
    to: email.to,
    subject: email.subject,
    date: email.date,
    messageId: email.messageId,
    text: email.text,
    ...email.textTruncated ? { textTruncated: true } : {}
  });
  const headers = {
    "content-type": "application/json",
    "x-ade-email": "1",
    // The desktop dedupes on it, so a resent message runs once.
    ...email.messageId ? { "webhook-id": email.messageId } : {}
  };
  const held = await holdHookDelivery(env, hook, { method: "POST", query: "", headers, bytes: new TextEncoder().encode(body) }, ctx);
  if (!held.ok) throw new InboundMailboxFullError();
}
__name(handleCustomHookEmail, "handleCustomHookEmail");
async function handleCustomHookRegister(request, env) {
  if (request.method !== "POST" && request.method !== "DELETE") return text2("method not allowed", 405);
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  if (contentLengthExceedsLimit(request.headers, MAX_CUSTOM_HOOK_REGISTRATION_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const bodyBytes = await readBodyWithinLimit(request, MAX_CUSTOM_HOOK_REGISTRATION_BYTES);
  if (!bodyBytes) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  let payload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const hookId = readString(payload, "hookId");
  if (!HOOK_ID_PATTERN.test(hookId)) return json2({ ok: false, error: "hookId is invalid" }, { status: 400 });
  const existing = await env.DB.prepare("select hook_id, account_id, token_hash from custom_hooks where hook_id = ? limit 1").bind(hookId).first();
  if (existing && existing.account_id !== accountId) {
    return json2({ ok: false, error: "hook belongs to another account" }, { status: 409 });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("delete from custom_hook_events where hook_id = ? and account_id = ?").bind(hookId, accountId).run();
    await env.DB.prepare("delete from custom_hooks where hook_id = ? and account_id = ?").bind(hookId, accountId).run();
    return json2({ ok: true, removed: Boolean(existing) });
  }
  const token = readString(payload, "token");
  if (token.length < MIN_HOOK_TOKEN_LENGTH || token.length > MAX_HOOK_TOKEN_LENGTH) {
    return json2({ ok: false, error: `token must be ${MIN_HOOK_TOKEN_LENGTH}-${MAX_HOOK_TOKEN_LENGTH} characters` }, { status: 400 });
  }
  if (!existing) {
    const owned = await env.DB.prepare("select count(*) as owned from custom_hooks where account_id = ?").bind(accountId).first();
    if (Number(owned?.owned ?? 0) >= MAX_HOOKS_PER_ACCOUNT) {
      return json2({ ok: false, error: "too many webhooks on this account" }, { status: 429 });
    }
  }
  const label = readString(payload, "label").slice(0, 120) || null;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const upsertResult = await env.DB.prepare(`
      insert into custom_hooks(hook_id, account_id, token_hash, label, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?)
      on conflict(hook_id) do update set
        token_hash = excluded.token_hash,
        label = coalesce(excluded.label, custom_hooks.label),
        updated_at = excluded.updated_at
      where custom_hooks.account_id = excluded.account_id
    `).bind(hookId, accountId, await sha256Hex(token), label, now, now).run();
  if ((upsertResult.meta?.changes ?? 1) === 0) {
    return json2({ ok: false, error: "hook belongs to another account" }, { status: 409 });
  }
  return json2({ ok: true, hookId, path: `/hooks/${hookId}/` });
}
__name(handleCustomHookRegister, "handleCustomHookRegister");
function hookRowToEvent(row) {
  let headers = {};
  try {
    const parsed = JSON.parse(row.headers_json);
    if (isRecord(parsed)) headers = parsed;
  } catch {
  }
  return {
    eventId: row.event_id,
    hookId: row.hook_id,
    method: row.method,
    query: row.query,
    headers,
    body: row.body,
    bodyEncoding: row.body_encoding,
    receivedAt: row.received_at
  };
}
__name(hookRowToEvent, "hookRowToEvent");
async function handleListCustomHookEvents(request, env) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  const url = new URL(request.url);
  const limit = parseLimit(url);
  const asked = parseHookIds(url.searchParams.get("hooks"));
  if (!asked.length) return json2({ events: [], hasMore: false });
  const forwarded = new Set(((await env.DB.prepare("select hook_id from custom_hooks where account_id = ? and forward_url is not null").bind(accountId).all()).results ?? []).map((row) => row.hook_id));
  const hookIds = asked.filter((hookId) => !forwarded.has(hookId));
  if (!hookIds.length) return json2({ events: [], hasMore: false });
  const refGroups = await Promise.all(chunk(hookIds, MAX_BOUND_IDS_PER_STATEMENT).map(async (group) => {
    const placeholders = group.map(() => "?").join(", ");
    return (await env.DB.prepare(`
        select seq as event_seq, event_id, length(cast(body as blob)) as body_bytes
          from custom_hook_events
         where account_id = ? and hook_id in (${placeholders})
         order by seq asc
         limit ?
      `).bind(accountId, ...group, limit + 1).all()).results ?? [];
  }));
  const refs = refGroups.flat().sort((left, right) => Number(left.event_seq) - Number(right.event_seq)).slice(0, limit + 1);
  const page = [];
  let bodyBytes = 0;
  for (const ref of refs.slice(0, limit)) {
    if (page.length > 0 && bodyBytes + Number(ref.body_bytes) > MAX_LISTED_BODY_BYTES) break;
    page.push(ref);
    bodyBytes += Number(ref.body_bytes);
  }
  const bodyGroups = await Promise.all(chunk(page.map((ref) => ref.event_id), MAX_BOUND_IDS_PER_STATEMENT).map(async (group) => {
    const placeholders = group.map(() => "?").join(", ");
    return (await env.DB.prepare(`
        select seq as event_seq, event_id, hook_id, method, query, headers_json, body, body_encoding, received_at
          from custom_hook_events
         where account_id = ? and event_id in (${placeholders})
      `).bind(accountId, ...group).all()).results ?? [];
  }));
  const rowsById = new Map(bodyGroups.flat().map((row) => [row.event_id, row]));
  const events = page.flatMap((ref) => {
    const row = rowsById.get(ref.event_id);
    return row ? [hookRowToEvent(row)] : [];
  });
  return json2({ events, hasMore: refs.length > page.length });
}
__name(handleListCustomHookEvents, "handleListCustomHookEvents");
var MAX_ACK_IDS = 500;
var MAX_LISTED_BODY_BYTES = 16 * 1024 * 1024;
var MAX_BOUND_IDS_PER_STATEMENT = 90;
function chunk(values, size) {
  const groups = [];
  for (let index = 0; index < values.length; index += size) groups.push(values.slice(index, index + size));
  return groups;
}
__name(chunk, "chunk");
async function handleAckCustomHookEvents(request, env) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  if (contentLengthExceedsLimit(request.headers, 64 * 1024)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const ackBytes = await readBodyWithinLimit(request, 64 * 1024);
  if (!ackBytes) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  let eventIds = [];
  try {
    const parsed = JSON.parse(new TextDecoder().decode(ackBytes));
    const raw = isRecord(parsed) && Array.isArray(parsed.eventIds) ? parsed.eventIds : [];
    eventIds = raw.filter((value) => typeof value === "string" && value.length > 0 && value.length <= 64);
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  if (!eventIds.length) return json2({ ok: true, acknowledged: 0 });
  if (eventIds.length > MAX_ACK_IDS) return json2({ ok: false, error: `at most ${MAX_ACK_IDS} ids per call` }, { status: 400 });
  let acknowledged = 0;
  for (const group of chunk(eventIds, MAX_BOUND_IDS_PER_STATEMENT)) {
    const result = await env.DB.prepare(`delete from custom_hook_events where account_id = ? and event_id in (${group.map(() => "?").join(", ")})`).bind(accountId, ...group).run();
    acknowledged += Number(result.meta?.changes ?? 0);
  }
  return json2({ ok: true, acknowledged });
}
__name(handleAckCustomHookEvents, "handleAckCustomHookEvents");
function parseHookIds(raw) {
  return (raw ?? "").split(",").map((value) => value.trim()).filter((value) => HOOK_ID_PATTERN.test(value)).slice(0, MAX_HOOKS_PER_ACCOUNT);
}
__name(parseHookIds, "parseHookIds");
async function handleCustomHookSubscription(request, env) {
  const upgradeRequired = requireWebSocketUpgrade(request);
  if (upgradeRequired) return upgradeRequired;
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  return await subscribeLinearTopic(env, hookTopic(accountId));
}
__name(handleCustomHookSubscription, "handleCustomHookSubscription");
async function removeCustomHooksForAccount(env, accountId) {
  await env.DB.prepare("delete from custom_hook_events where account_id = ?").bind(accountId).run();
  await env.DB.prepare("delete from custom_hooks where account_id = ?").bind(accountId).run();
}
__name(removeCustomHooksForAccount, "removeCustomHooksForAccount");

// ../desktop/src/shared/linearWebSignIn.ts
var WEB_RETURN_ORIGINS = {
  "web-ade": "https://app.ade-app.dev",
  "web-daex": "https://app.daex.dev"
};
var LINEAR_WEB_RETURN_PATH = "/linear-return";
function linearWebReturnPage(state) {
  const mark = state.slice(0, Math.max(0, state.indexOf(".")));
  return Object.hasOwn(WEB_RETURN_ORIGINS, mark) ? `${WEB_RETURN_ORIGINS[mark]}${LINEAR_WEB_RETURN_PATH}` : null;
}
__name(linearWebReturnPage, "linearWebReturnPage");

// src/linearEvents.ts
var MAX_LINEAR_WEBHOOK_BODY_BYTES = 1024 * 1024;
var MAX_LINEAR_REGISTRATION_BODY_BYTES = 16 * 1024;
var MAX_LINEAR_WEBHOOK_SECRET_LENGTH = 512;
var MAX_LINEAR_ORG_ID_LENGTH = 128;
var LINEAR_WEBHOOK_REPLAY_WINDOW_MS = 6e4;
var LINEAR_WEBHOOK_ORG_IP_LIMIT_PER_MIN = 600;
var LINEAR_WEBHOOK_SIGFAIL_PER_ORG_LIMIT_PER_MIN = 30;
var LINEAR_WEBHOOK_SIGFAIL_DISTINCT_ORGS_PER_MIN = 30;
var MAX_TRACKED_UNREGISTERED_APP_BODIES = 2048;
var MAX_LINEAR_AUTHORITY_CACHE_ENTRIES = 1e3;
var recentUnregisteredAppBodies = /* @__PURE__ */ new Map();
var inFlightUnregisteredAppBodies = /* @__PURE__ */ new Map();
var linearWebhookAuthorityByTokenHash = /* @__PURE__ */ new Map();
registerWebhookRateLimitReset(() => {
  recentUnregisteredAppBodies.clear();
  inFlightUnregisteredAppBodies.clear();
  linearWebhookAuthorityByTokenHash.clear();
});
function hasRecentUnregisteredAppBody(key, now) {
  const seenAt = recentUnregisteredAppBodies.get(key);
  if (seenAt == null) return false;
  if (now - seenAt > LINEAR_WEBHOOK_REPLAY_WINDOW_MS * 2) {
    recentUnregisteredAppBodies.delete(key);
    return false;
  }
  return true;
}
__name(hasRecentUnregisteredAppBody, "hasRecentUnregisteredAppBody");
function recordUnregisteredAppBody(key, now) {
  if (recentUnregisteredAppBodies.size >= MAX_TRACKED_UNREGISTERED_APP_BODIES) {
    for (const [k, ts] of recentUnregisteredAppBodies) {
      if (now - ts > LINEAR_WEBHOOK_REPLAY_WINDOW_MS * 2) recentUnregisteredAppBodies.delete(k);
    }
    if (recentUnregisteredAppBodies.size >= MAX_TRACKED_UNREGISTERED_APP_BODIES) {
      const oldest = recentUnregisteredAppBodies.keys().next();
      if (!oldest.done) recentUnregisteredAppBodies.delete(oldest.value);
    }
  }
  recentUnregisteredAppBodies.set(key, now);
}
__name(recordUnregisteredAppBody, "recordUnregisteredAppBody");
async function signLinearWebhookBody(secret, body) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder2.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = typeof body === "string" ? encoder2.encode(body) : body;
  return toHex(await crypto.subtle.sign("HMAC", key, data));
}
__name(signLinearWebhookBody, "signLinearWebhookBody");
async function verifyLinearSignature(secret, body, signature) {
  if (!secret.trim() || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = await signLinearWebhookBody(secret, body);
  return constantTimeEqual(expected.toLowerCase(), signature.toLowerCase());
}
__name(verifyLinearSignature, "verifyLinearSignature");
var LINEAR_ACCOUNT_MAPPING_VERIFY_TTL_MS = 6 * 60 * 6e4;
async function readLinearOrganizationAccount(env, organizationId) {
  return await env.DB.prepare("select account_id, account_verified_at from linear_organizations where org_id = ? limit 1").bind(organizationId).first();
}
__name(readLinearOrganizationAccount, "readLinearOrganizationAccount");
async function verifyLinearWebhookAuthority(request, env) {
  const authorization = readAuthorizationHeader(request);
  const tokenHash = await sha256Hex(authorization);
  const cached = linearWebhookAuthorityByTokenHash.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    return { authorized: true };
  }
  if (cached) linearWebhookAuthorityByTokenHash.delete(tokenHash);
  let response;
  try {
    response = await fetch(linearGraphqlUrl(env), {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: JSON.stringify({ query: "query { webhooks(first: 1) { nodes { id } } }" })
    });
  } catch {
    return {
      authorized: false,
      response: json2({ ok: false, error: "Unable to verify Linear webhook authority" }, { status: 502 })
    };
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || Array.isArray(payload.errors) && payload.errors.length > 0 || payload.data?.webhooks == null) {
    return {
      authorized: false,
      response: json2(
        { ok: false, error: "Linear webhook authority required (workspace admin or admin-scoped token)" },
        { status: 403 }
      )
    };
  }
  linearWebhookAuthorityByTokenHash.set(tokenHash, { expiresAt: Date.now() + 5 * 6e4 });
  evictExpiredCacheEntries(linearWebhookAuthorityByTokenHash, MAX_LINEAR_AUTHORITY_CACHE_ENTRIES);
  return { authorized: true };
}
__name(verifyLinearWebhookAuthority, "verifyLinearWebhookAuthority");
async function handleLinearOrganizationRegister(request, env) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const auth = await verifyLinearViewerOrganization(request, env);
  if (!auth.authorized) return auth.response;
  const authority = await verifyLinearWebhookAuthority(request, env);
  if (!authority.authorized) return authority.response;
  const accountId = await authenticateAccount(request, env);
  if (contentLengthExceedsLimit(request.headers, MAX_LINEAR_REGISTRATION_BODY_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const body = await readBodyWithinLimit(request, MAX_LINEAR_REGISTRATION_BODY_BYTES);
  if (!body) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  let payload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body));
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const secret = typeof payload.secret === "string" ? payload.secret.trim() : "";
  if (!secret) return json2({ ok: false, error: "secret is required" }, { status: 400 });
  if (secret.length > MAX_LINEAR_WEBHOOK_SECRET_LENGTH) {
    return json2({ ok: false, error: `secret must be at most ${MAX_LINEAR_WEBHOOK_SECRET_LENGTH} characters` }, { status: 400 });
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare(`
      insert into linear_organizations(org_id, webhook_secret, registered_at, updated_at, account_id, account_verified_at)
      values (?, ?, ?, ?, ?, ?)
      on conflict(org_id) do update set
        webhook_secret = excluded.webhook_secret,
        updated_at = excluded.updated_at,
        account_id = case
          when excluded.account_id is null then linear_organizations.account_id
          when linear_organizations.account_id is not null then linear_organizations.account_id
          when linear_organizations.unlinked_account_id = excluded.account_id then null
          else excluded.account_id
        end,
        account_verified_at = case
          when excluded.account_id is not null and (
            linear_organizations.account_id = excluded.account_id
            or (linear_organizations.account_id is null and coalesce(linear_organizations.unlinked_account_id, '') <> excluded.account_id)
          ) then excluded.account_verified_at
          else linear_organizations.account_verified_at
        end,
        unlinked_account_id = case
          when excluded.account_id is null then linear_organizations.unlinked_account_id
          when linear_organizations.account_id is not null then linear_organizations.unlinked_account_id
          when linear_organizations.unlinked_account_id = excluded.account_id then linear_organizations.unlinked_account_id
          else null
        end
    `).bind(auth.organizationId, secret, now, now, accountId, accountId ? now : null).run();
  if (accountId) {
    await env.DB.prepare(`
        update linear_events
           set account_id = ?
         where org_id = ?
           and account_id is null
           and exists (
             select 1
               from linear_organizations
              where org_id = ? and account_id = ?
           )
      `).bind(accountId, auth.organizationId, auth.organizationId, accountId).run();
  }
  return json2({ organizationId: auth.organizationId });
}
__name(handleLinearOrganizationRegister, "handleLinearOrganizationRegister");
function handleLinearOAuthCallback(request) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const params = new URL(request.url).searchParams;
  const callback = new URLSearchParams();
  const error2 = params.get("error");
  if (error2) {
    callback.set("error", error2);
    const description = params.get("error_description");
    if (description) callback.set("error_description", description);
  } else {
    callback.set("code", params.get("code") ?? "");
  }
  const state = params.get("state") ?? "";
  callback.set("state", state);
  const query = callback.toString().replace(/\+/g, "%20");
  const webPage = linearWebReturnPage(state);
  return new Response(null, {
    status: 302,
    headers: { location: webPage ? `${webPage}#${query}` : `ade://linear-oauth?${query}` }
  });
}
__name(handleLinearOAuthCallback, "handleLinearOAuthCallback");
async function handleLinearWebhook(request, env, ctx) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  if (contentLengthExceedsLimit(request.headers, MAX_LINEAR_WEBHOOK_BODY_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const body = await readBodyWithinLimit(request, MAX_LINEAR_WEBHOOK_BODY_BYTES);
  if (!body) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const rawBody = new TextDecoder().decode(body);
  let payload;
  try {
    const parsed = JSON.parse(rawBody);
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const organizationId = readString(payload, "organizationId");
  if (!organizationId || organizationId.length > MAX_LINEAR_ORG_ID_LENGTH) {
    return json2({ ok: false, error: "organizationId is required" }, { status: 400 });
  }
  const knownOrg = isWebhookKnownTarget("linear:org", organizationId);
  if (!knownOrg && isWebhookDistinctTargetsThrottled(request, "linear:sigfail-orgs", LINEAR_WEBHOOK_SIGFAIL_DISTINCT_ORGS_PER_MIN) || isWebhookTargetThrottled(request, "linear:sigfail", organizationId, LINEAR_WEBHOOK_SIGFAIL_PER_ORG_LIMIT_PER_MIN) || !admitWebhookByKey(request, "linear:org", organizationId, LINEAR_WEBHOOK_ORG_IP_LIMIT_PER_MIN)) {
    return json2({ ok: false, error: "rate limited" }, { status: 429, headers: { "retry-after": "60" } });
  }
  const organization = await env.DB.prepare("select webhook_secret, account_id from linear_organizations where org_id = ? limit 1").bind(organizationId).first();
  const signature = request.headers.get("linear-signature")?.trim() ?? "";
  const appSecret = env.LINEAR_APP_WEBHOOK_SECRET?.trim() || null;
  const appSecrets = [appSecret, env.LINEAR_APP_WEBHOOK_SECRET_ALT?.trim() || null].filter((value) => Boolean(value));
  const signedByOrganization = organization ? await verifyLinearSignature(organization.webhook_secret, body, signature) : false;
  let signedByApp = false;
  if (!signedByOrganization) {
    for (const candidate of appSecrets) {
      if (await verifyLinearSignature(candidate, body, signature)) {
        signedByApp = true;
        break;
      }
    }
  }
  if (!signedByOrganization && !signedByApp) {
    noteWebhookTargetFailure(request, "linear:sigfail", organizationId);
    noteWebhookDistinctTargetFailure(request, "linear:sigfail-orgs", organizationId);
    console.warn("linear_webhook.signature_rejected", {
      organizationId,
      organizationRegistered: Boolean(organization),
      appSecretConfigured: Boolean(appSecret),
      signaturePresent: signature.length > 0,
      signatureHexShaped: /^[0-9a-f]{64}$/i.test(signature),
      eventType: request.headers.get("linear-event")
    });
    return json2({ ok: false, error: "signature mismatch" }, { status: 401 });
  }
  markWebhookKnownTarget("linear:org", organizationId);
  const webhookTimestamp = typeof payload.webhookTimestamp === "number" ? payload.webhookTimestamp : Number(payload.webhookTimestamp);
  if (!Number.isFinite(webhookTimestamp) || Math.abs(Date.now() - webhookTimestamp) > LINEAR_WEBHOOK_REPLAY_WINDOW_MS) {
    return json2({ ok: false, error: "stale webhook timestamp" }, { status: 401 });
  }
  const eventType = readString(payload, "type") || request.headers.get("linear-event")?.trim();
  const action = readString(payload, "action");
  if (!eventType || !action) {
    return json2({ ok: false, error: "event type and action are required" }, { status: 400 });
  }
  const bodyHash = await sha256Hex(body);
  const eventId = request.headers.get("linear-delivery")?.trim() || `sha256:${bodyHash}`;
  const unregisteredAppKey = signedByApp && !organization ? `${organizationId}:${bodyHash}` : null;
  let resolveInFlight;
  if (unregisteredAppKey) {
    for (; ; ) {
      if (hasRecentUnregisteredAppBody(unregisteredAppKey, Date.now())) {
        return json2({ ok: true, duplicate: true, eventId });
      }
      const pending = inFlightUnregisteredAppBodies.get(unregisteredAppKey);
      if (!pending) break;
      const persisted = await pending;
      if (persisted) return json2({ ok: true, duplicate: true, eventId });
    }
    const flight = new Promise((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightUnregisteredAppBodies.set(unregisteredAppKey, flight);
  }
  let persistedUnregistered = false;
  let agentRoute = null;
  try {
    const existing = await env.DB.prepare("select body from linear_events where org_id = ? and event_id = ? limit 1").bind(organizationId, eventId).first();
    if (existing) {
      if (unregisteredAppKey && existing.body === rawBody) {
        persistedUnregistered = true;
        recordUnregisteredAppBody(unregisteredAppKey, Date.now());
      }
      return json2({ ok: true, duplicate: true, eventId });
    }
    const receivedAt = (/* @__PURE__ */ new Date()).toISOString();
    agentRoute = eventType === "AgentSessionEvent" ? await routeLinearAgentSessionEvent(env, organizationId, action, payload, receivedAt) : null;
    const inserted = await env.DB.prepare(`
        insert or ignore into linear_events(org_id, event_id, event_type, action, received_at, body, account_id, routed_account_id)
        values (?, ?, ?, ?, ?, ?,
          case when ? = 1 then ? else (select account_id from linear_organizations where org_id = ? limit 1) end,
          ?)
      `).bind(
      organizationId,
      eventId,
      eventType,
      action,
      receivedAt,
      rawBody,
      agentRoute ? 1 : 0,
      agentRoute?.routed ? agentRoute.accountId : null,
      organizationId,
      agentRoute?.routed ? agentRoute.accountId : null
    ).run();
    if (unregisteredAppKey) {
      const insertedChanges = inserted?.meta?.changes;
      if (insertedChanges === void 0 || insertedChanges > 0) {
        persistedUnregistered = true;
        recordUnregisteredAppBody(unregisteredAppKey, Date.now());
      } else {
        const stored = await env.DB.prepare("select body from linear_events where org_id = ? and event_id = ? limit 1").bind(organizationId, eventId).first();
        if (stored?.body === rawBody) {
          persistedUnregistered = true;
          recordUnregisteredAppBody(unregisteredAppKey, Date.now());
        }
      }
    }
  } finally {
    if (unregisteredAppKey) {
      inFlightUnregisteredAppBodies.delete(unregisteredAppKey);
      if (resolveInFlight) resolveInFlight(persistedUnregistered);
    }
  }
  await runAfterResponse(ctx, async () => {
    const tasks = [
      notifyLinearTopic(env, `linear-org:${organizationId}`, { t: "linear_delivery", orgId: organizationId }),
      pruneEventsAfterDelivery(env, "linear_events")
    ];
    if (agentRoute?.routed) {
      tasks.push(notifyLinearTopic(env, `linear-account:${agentRoute.accountId}`, { t: "linear_delivery" }));
    }
    tasks.push(wakeCloudComputersForTopics(env, [
      { topic: `linear-org:${organizationId}`, facts: linearEventFacts(eventType, action, payload, eventId) },
      ...agentRoute?.routed ? [`linear-account:${agentRoute.accountId}`] : []
    ]));
    if (agentRoute?.acknowledgement) {
      tasks.push(postLinearAgentAcknowledgement(env, organizationId, agentRoute.acknowledgement));
    }
    await awaitAllBackgroundTasks(tasks, "linear_background_task_failed");
  }, "linear_background_task_failed");
  return json2({ ok: true, duplicate: false, eventId });
}
__name(handleLinearWebhook, "handleLinearWebhook");
function linearRowToEvent(row) {
  const cursor = `seq:${Math.max(0, Math.trunc(Number(row.event_seq) || 0))}`;
  return {
    cursor,
    eventId: row.event_id,
    eventType: row.event_type,
    action: row.action,
    createdAt: row.received_at,
    body: row.body,
    routedAccountId: row.routed_account_id ?? null
  };
}
__name(linearRowToEvent, "linearRowToEvent");
function nextLinearCursor(rows, fallback) {
  const latest = rows.reduce((max, row) => Math.max(max, Math.trunc(Number(row.event_seq) || 0)), 0);
  return latest > 0 ? `seq:${latest}` : fallback || null;
}
__name(nextLinearCursor, "nextLinearCursor");
async function authorizeLinearEventsRead(request, env, organizationId, allowAgentMembers) {
  const accountId = await authenticateAccount(request, env);
  const hasLinearAuthorization = Boolean(readAuthorizationHeader(request));
  let matchedOrgOwner = false;
  if (accountId) {
    const orgRow = await readLinearOrganizationAccount(env, organizationId);
    if (orgRow?.account_id === accountId) {
      matchedOrgOwner = true;
      const verifiedAtMs = typeof orgRow.account_verified_at === "string" ? Date.parse(orgRow.account_verified_at) : NaN;
      if (Number.isFinite(verifiedAtMs) && Date.now() - verifiedAtMs <= LINEAR_ACCOUNT_MAPPING_VERIFY_TTL_MS) {
        return { authorized: true, accountId, routedOnly: false };
      }
    } else if (!hasLinearAuthorization && allowAgentMembers && await linearAgentMemberAccountMatches(env, organizationId, accountId)) {
      return { authorized: true, accountId, routedOnly: true };
    }
  }
  let legacyError = null;
  const auth = await verifyLinearViewerOrganization(request, env);
  if (!auth.authorized) {
    legacyError = auth.response;
  } else if (auth.organizationId !== organizationId) {
    legacyError = json2({ ok: false, error: "forbidden" }, { status: 403 });
  } else {
    const authority = await verifyLinearWebhookAuthority(request, env);
    if (!authority.authorized) legacyError = authority.response;
  }
  if (!legacyError) {
    if (matchedOrgOwner && accountId) {
      await env.DB.prepare("update linear_organizations set account_verified_at = ? where org_id = ? and account_id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), organizationId, accountId).run().catch(() => {
      });
      return { authorized: true, accountId, routedOnly: false };
    }
    return { authorized: true, accountId: null, routedOnly: false };
  }
  if (accountId && hasLinearAuthorization && allowAgentMembers && await linearAgentMemberAccountMatches(env, organizationId, accountId)) {
    return { authorized: true, accountId, routedOnly: true };
  }
  return { authorized: false, response: legacyError };
}
__name(authorizeLinearEventsRead, "authorizeLinearEventsRead");
async function handleListLinearEvents(request, env, organizationId) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const authorization = await authorizeLinearEventsRead(request, env, organizationId, true);
  if (!authorization.authorized) return authorization.response;
  const { accountId, routedOnly } = authorization;
  const url = new URL(request.url);
  const limit = parseLimit(url);
  let after = url.searchParams.get("after")?.trim() || "";
  const accountPredicate = accountId ? routedOnly ? " and routed_account_id = ?" : " and account_id = ?" : "";
  const accountBinding = accountId ? [accountId] : [];
  let rows;
  let cursorExpired = false;
  if (after) {
    const sequenceCursor = parseSequenceCursor(after);
    if (sequenceCursor != null) {
      ({ rows, after } = await readPageAfter(env.DB, "linear_events", sequenceCursor, env.DB.prepare(`
          select rowid as event_seq, event_id, event_type, action, received_at, body, routed_account_id
            from linear_events
           where org_id = ?${accountPredicate} and rowid > ${pageStartSql("linear_events")}
           order by rowid asc
           limit ?
        `).bind(organizationId, ...accountBinding, sequenceCursor, sequenceCursor, limit)));
    } else {
      const cursor = await env.DB.prepare(`select rowid as event_seq, event_id from linear_events where org_id = ?${accountPredicate} and event_id = ? limit 1`).bind(organizationId, ...accountBinding, after).first();
      if (cursor) {
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, event_type, action, received_at, body, routed_account_id
              from linear_events
             where org_id = ?${accountPredicate} and rowid > ?
             order by rowid asc
             limit ?
          `).bind(organizationId, ...accountBinding, cursor.event_seq, limit).all()).results ?? [];
      } else {
        cursorExpired = true;
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, event_type, action, received_at, body, routed_account_id
              from linear_events
             where org_id = ?${accountPredicate}
             order by rowid desc
             limit ?
          `).bind(organizationId, ...accountBinding, limit).all()).results ?? [];
      }
    }
  } else {
    rows = (await env.DB.prepare(`
        select rowid as event_seq, event_id, event_type, action, received_at, body, routed_account_id
          from linear_events
         where org_id = ?${accountPredicate}
         order by rowid desc
         limit ?
      `).bind(organizationId, ...accountBinding, limit).all()).results ?? [];
  }
  return json2({
    events: rows.map(linearRowToEvent),
    nextCursor: nextLinearCursor(rows, after),
    cursorExpired
  });
}
__name(handleListLinearEvents, "handleListLinearEvents");
async function handleLinearOrganizationSubscription(request, env, organizationId) {
  const upgradeRequired = requireWebSocketUpgrade(request);
  if (upgradeRequired) return upgradeRequired;
  const authorization = await authorizeLinearEventsRead(request, env, organizationId, false);
  if (!authorization.authorized) return authorization.response;
  return await subscribeLinearTopic(env, `linear-org:${organizationId}`);
}
__name(handleLinearOrganizationSubscription, "handleLinearOrganizationSubscription");

// src/cursorEvents.ts
var MAX_CURSOR_WEBHOOK_BODY_BYTES = 64 * 1024;
var MAX_CURSOR_REGISTRATION_BODY_BYTES = 16 * 1024;
var MAX_CURSOR_WEBHOOK_SECRET_LENGTH = 512;
var MIN_CURSOR_WEBHOOK_SECRET_LENGTH = 32;
var CURSOR_WEBHOOK_REPLAY_WINDOW_MS = 5 * 6e4;
var MAX_CURSOR_SID_LENGTH = 128;
var CURSOR_WEBHOOK_TARGET_IP_LIMIT_PER_MIN = 600;
var CURSOR_WEBHOOK_LEGACY_IP_LIMIT_PER_MIN = 1200;
var CURSOR_WEBHOOK_SIGFAIL_SID_LIMIT_PER_MIN = 30;
var CURSOR_WEBHOOK_SIGFAIL_LEGACY_LIMIT_PER_MIN = 240;
var CURSOR_WEBHOOK_SIGFAIL_DISTINCT_SIDS_PER_MIN = 30;
var CURSOR_ENV_SECRET_ID = "env";
var MAX_CURSOR_STORED_EVENTS_PER_SECRET = 500;
var MAX_ANONYMOUS_CURSOR_REGISTRATIONS_PER_DAY = 2e3;
var MAX_ANONYMOUS_CURSOR_REGISTRATIONS_PER_IP_PER_DAY = 20;
var MAX_ANONYMOUS_CURSOR_EVENTS_PER_DAY = 5e4;
function parseCursorWebhookTimestamp(payload) {
  const raw = payload.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1e3;
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber > 1e12 ? asNumber : asNumber * 1e3;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
__name(parseCursorWebhookTimestamp, "parseCursorWebhookTimestamp");
var MAX_LEGACY_UNOWNED_SECRETS_SCANNED = 100;
var MAX_LEGACY_OWNED_SECRETS_SCANNED = 200;
var MAX_CURSOR_SECRETS_PER_ACCOUNT = 32;
async function listLegacyCursorWebhookSecrets(env) {
  const owned = (await env.DB.prepare(`
      select id, webhook_secret, account_id
        from cursor_webhook_secrets
       where account_id is not null
       order by max(updated_at, coalesce(last_polled_at, updated_at)) desc
       limit ?
    `).bind(MAX_LEGACY_OWNED_SECRETS_SCANNED).all()).results ?? [];
  const unowned = (await env.DB.prepare(`
      select id, webhook_secret, account_id
        from cursor_webhook_secrets
       where account_id is null and last_polled_at is not null
       order by last_polled_at desc
       limit ?
    `).bind(MAX_LEGACY_UNOWNED_SECRETS_SCANNED).all()).results ?? [];
  return [...owned, ...unowned];
}
__name(listLegacyCursorWebhookSecrets, "listLegacyCursorWebhookSecrets");
async function matchCursorWebhookSecret(env, body, signature, secretId) {
  const envSecret = env.CURSOR_WEBHOOK_SECRET?.trim() || "";
  if (secretId === CURSOR_ENV_SECRET_ID) {
    return envSecret && await verifyGitHubSignature(envSecret, body, signature) ? { id: CURSOR_ENV_SECRET_ID, webhook_secret: envSecret, account_id: null } : null;
  }
  if (secretId) {
    const row = await env.DB.prepare("select id, webhook_secret, account_id from cursor_webhook_secrets where id = ? limit 1").bind(secretId).first();
    return row && await verifyGitHubSignature(row.webhook_secret, body, signature) ? row : null;
  }
  if (envSecret && await verifyGitHubSignature(envSecret, body, signature)) {
    return { id: CURSOR_ENV_SECRET_ID, webhook_secret: envSecret, account_id: null };
  }
  const registered = await listLegacyCursorWebhookSecrets(env);
  for (const row of registered) {
    if (await verifyGitHubSignature(row.webhook_secret, body, signature)) return row;
  }
  return null;
}
__name(matchCursorWebhookSecret, "matchCursorWebhookSecret");
async function findPolledCursorSecret(env, bearer) {
  const match = await env.DB.prepare("select id, webhook_secret, account_id, last_polled_at from cursor_webhook_secrets where webhook_secret = ? limit 1").bind(bearer).first();
  if (!match || !constantTimeEqual(bearer, match.webhook_secret)) return null;
  try {
    await touchCursorWebhookSecret(env, match.id, match.last_polled_at);
  } catch {
  }
  return match;
}
__name(findPolledCursorSecret, "findPolledCursorSecret");
async function authorizeCursorEventsRead(request, env) {
  const accountId = await authenticateAccount(request, env);
  const bearer = readBearerToken(request);
  const envSecret = env.CURSOR_WEBHOOK_SECRET?.trim() || "";
  const bearerIsEnvSecret = Boolean(bearer && envSecret && constantTimeEqual(bearer, envSecret));
  if (accountId) {
    let secretKnown = true;
    if (bearer && !bearerIsEnvSecret) {
      try {
        secretKnown = Boolean(await findPolledCursorSecret(env, bearer));
      } catch (error2) {
        secretKnown = true;
        logCloudflareTransient("ade-webhook-relay", "cursor_secret_lookup", "/cursor/events", error2);
      }
    }
    return { accountId, secretId: null, secretKnown };
  }
  if (bearerIsEnvSecret) {
    return { accountId: null, secretId: CURSOR_ENV_SECRET_ID, secretKnown: true };
  }
  if (bearer) {
    const match = await findPolledCursorSecret(env, bearer);
    if (match) return { accountId: match.account_id, secretId: match.id, secretKnown: true };
  }
  return json2({ ok: false, error: "unauthorized" }, { status: 401 });
}
__name(authorizeCursorEventsRead, "authorizeCursorEventsRead");
var CURSOR_SECRET_TOUCH_INTERVAL_MS = 60 * 60 * 1e3;
var CURSOR_SECRET_IDLE_DAYS = 30;
async function touchCursorWebhookSecret(env, id2, lastPolledAt) {
  const last = lastPolledAt ? Date.parse(lastPolledAt) : Number.NaN;
  if (Number.isFinite(last) && Date.now() - last < CURSOR_SECRET_TOUCH_INTERVAL_MS) return;
  await env.DB.prepare("update cursor_webhook_secrets set last_polled_at = ? where id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), id2).run();
}
__name(touchCursorWebhookSecret, "touchCursorWebhookSecret");
async function sweepIdleCursorWebhookSecrets(env) {
  if (!claimPeriodicRun(env.DB, "sweep-cursor-secrets", 60 * 60 * 1e3)) return;
  const cutoff = new Date(Date.now() - CURSOR_SECRET_IDLE_DAYS * 24 * 60 * 60 * 1e3).toISOString();
  await env.DB.prepare(`
      delete from cursor_webhook_secrets
       where account_id is null
         and coalesce(last_polled_at, registered_at) < ?
    `).bind(cutoff).run();
  const dayCutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1e3).toISOString().slice(0, 10);
  await env.DB.prepare("delete from relay_daily_counts where day < ?").bind(dayCutoff).run();
}
__name(sweepIdleCursorWebhookSecrets, "sweepIdleCursorWebhookSecrets");
function utcDay() {
  return (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
}
__name(utcDay, "utcDay");
async function bumpDailyCount(env, scope, limit) {
  const day = utcDay();
  const result = await env.DB.prepare(`
      insert into relay_daily_counts(scope, day, count) values (?, ?, 1)
      on conflict(scope, day) do update set count = count + 1
      where relay_daily_counts.count < ?
    `).bind(scope, day, limit).run();
  return (result.meta?.changes ?? 0) > 0;
}
__name(bumpDailyCount, "bumpDailyCount");
function clientIp(request) {
  return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}
__name(clientIp, "clientIp");
async function handleCursorRegister(request, env) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  if (contentLengthExceedsLimit(request.headers, MAX_CURSOR_REGISTRATION_BODY_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const body = await readBodyWithinLimit(request, MAX_CURSOR_REGISTRATION_BODY_BYTES);
  if (!body) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  let payload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body));
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const secret = typeof payload.secret === "string" ? payload.secret.trim() : "";
  if (!secret) return json2({ ok: false, error: "secret is required" }, { status: 400 });
  if (secret.length < MIN_CURSOR_WEBHOOK_SECRET_LENGTH) {
    return json2({ ok: false, error: `secret must be at least ${MIN_CURSOR_WEBHOOK_SECRET_LENGTH} characters` }, { status: 400 });
  }
  if (secret.length > MAX_CURSOR_WEBHOOK_SECRET_LENGTH) {
    return json2({ ok: false, error: `secret must be at most ${MAX_CURSOR_WEBHOOK_SECRET_LENGTH} characters` }, { status: 400 });
  }
  const accountId = await authenticateAccount(request, env);
  const bearer = readBearerToken(request);
  const envSecret = env.CURSOR_WEBHOOK_SECRET?.trim() || "";
  const bearerMatchesSecret = Boolean(bearer && constantTimeEqual(bearer, secret));
  const bearerMatchesEnv = Boolean(bearer && envSecret && constantTimeEqual(bearer, envSecret));
  if (!accountId && !bearerMatchesSecret && !bearerMatchesEnv) {
    return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const existing = await env.DB.prepare("select id from cursor_webhook_secrets where webhook_secret = ? limit 1").bind(secret).first();
  if (!accountId && !existing) {
    const salt = env.CURSOR_WEBHOOK_SECRET?.trim() || env.GITHUB_WEBHOOK_SECRET?.trim() || "";
    const ipKey = (await sha256Hex(`cursor-register:${salt}:${quotaAddress(clientIp(request))}`)).slice(0, 24);
    const ipAllowed = await bumpDailyCount(
      env,
      `cursor-register-ip:${ipKey}`,
      MAX_ANONYMOUS_CURSOR_REGISTRATIONS_PER_IP_PER_DAY
    );
    if (!ipAllowed) {
      return json2({ ok: false, error: "too many registrations; try again tomorrow" }, { status: 429 });
    }
    const globalAllowed = await bumpDailyCount(
      env,
      "cursor-register",
      MAX_ANONYMOUS_CURSOR_REGISTRATIONS_PER_DAY
    );
    if (!globalAllowed) {
      return json2({ ok: false, error: "too many registrations; try again tomorrow" }, { status: 429 });
    }
  }
  const id2 = existing?.id ?? `secret:${await sha256Hex(secret)}`;
  await env.DB.prepare(`
      insert into cursor_webhook_secrets(id, webhook_secret, account_id, registered_at, updated_at, unlinked_account_id)
      values (?, ?, ?, ?, ?, null)
      on conflict(id) do update set
        webhook_secret = excluded.webhook_secret,
        updated_at = excluded.updated_at,
        account_id = case
          when excluded.account_id is null then cursor_webhook_secrets.account_id
          when cursor_webhook_secrets.account_id is not null then cursor_webhook_secrets.account_id
          when cursor_webhook_secrets.unlinked_account_id = excluded.account_id then null
          else excluded.account_id
        end,
        unlinked_account_id = case
          when excluded.account_id is null then cursor_webhook_secrets.unlinked_account_id
          when cursor_webhook_secrets.account_id is not null then cursor_webhook_secrets.unlinked_account_id
          when cursor_webhook_secrets.unlinked_account_id = excluded.account_id then cursor_webhook_secrets.unlinked_account_id
          else null
        end
    `).bind(id2, secret, accountId, now, now).run();
  if (accountId) {
    await env.DB.prepare(`
        update cursor_events
           set account_id = ?
         where secret_id = ?
           and account_id is null
      `).bind(accountId, id2).run();
    await env.DB.prepare(`
        delete from cursor_webhook_secrets
         where account_id = ?
           and id not in (
             select id from cursor_webhook_secrets
              where account_id = ?
              order by max(updated_at, coalesce(last_polled_at, updated_at)) desc, id desc
              limit ?
           )
      `).bind(accountId, accountId, MAX_CURSOR_SECRETS_PER_ACCOUNT).run();
  }
  try {
    await sweepIdleCursorWebhookSecrets(env);
  } catch {
  }
  return json2({ ok: true, secretId: id2 });
}
__name(handleCursorRegister, "handleCursorRegister");
async function handleCursorWebhook(request, env, ctx) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const rawSid = new URL(request.url).searchParams.get("sid")?.trim() || null;
  if (rawSid && rawSid.length > MAX_CURSOR_SID_LENGTH) {
    return json2({ ok: false, error: "signature mismatch" }, { status: 401 });
  }
  const secretId = rawSid;
  const targetKey = secretId ?? "legacy";
  const knownSid = secretId ? isWebhookKnownTarget("cursor:sid", secretId) : false;
  const sigFailLimit = secretId ? CURSOR_WEBHOOK_SIGFAIL_SID_LIMIT_PER_MIN : CURSOR_WEBHOOK_SIGFAIL_LEGACY_LIMIT_PER_MIN;
  const ipLimit = secretId ? CURSOR_WEBHOOK_TARGET_IP_LIMIT_PER_MIN : CURSOR_WEBHOOK_LEGACY_IP_LIMIT_PER_MIN;
  if (secretId && !knownSid && isWebhookDistinctTargetsThrottled(request, "cursor:sigfail-sids", CURSOR_WEBHOOK_SIGFAIL_DISTINCT_SIDS_PER_MIN) || isWebhookTargetThrottled(request, "cursor:sigfail", targetKey, sigFailLimit) || !admitWebhookByKey(request, "cursor:sid", targetKey, ipLimit)) {
    return json2({ ok: false, error: "rate limited" }, { status: 429, headers: { "retry-after": "60" } });
  }
  if (contentLengthExceedsLimit(request.headers, MAX_CURSOR_WEBHOOK_BODY_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const body = await readBodyWithinLimit(request, MAX_CURSOR_WEBHOOK_BODY_BYTES);
  if (!body) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const signature = request.headers.get("x-webhook-signature")?.trim() ?? "";
  if (!hasValidGitHubSignatureShape(signature)) {
    noteWebhookTargetFailure(request, "cursor:sigfail", targetKey);
    if (secretId) noteWebhookDistinctTargetFailure(request, "cursor:sigfail-sids", secretId);
    return json2({ ok: false, error: "signature mismatch" }, { status: 401 });
  }
  const matchedSecret = await matchCursorWebhookSecret(env, body, signature, secretId);
  if (!matchedSecret) {
    noteWebhookTargetFailure(request, "cursor:sigfail", targetKey);
    if (secretId) noteWebhookDistinctTargetFailure(request, "cursor:sigfail-sids", secretId);
    return json2({ ok: false, error: "signature mismatch" }, { status: 401 });
  }
  if (secretId) markWebhookKnownTarget("cursor:sid", secretId);
  const rawBody = new TextDecoder().decode(body);
  let payload;
  try {
    const parsed = JSON.parse(rawBody);
    if (!isRecord(parsed)) throw new Error("invalid payload");
    payload = parsed;
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const webhookTimestamp = parseCursorWebhookTimestamp(payload);
  if (webhookTimestamp != null && Math.abs(Date.now() - webhookTimestamp) > CURSOR_WEBHOOK_REPLAY_WINDOW_MS) {
    return json2({ ok: false, error: "stale webhook timestamp" }, { status: 401 });
  }
  const eventType = request.headers.get("x-webhook-event")?.trim() || readString(payload, "event") || "statusChange";
  const status = readString(payload, "status");
  const agentId = readString(payload, "id");
  if (!status || !agentId) {
    return json2({ ok: false, error: "id and status are required" }, { status: 400 });
  }
  const eventId = request.headers.get("x-webhook-id")?.trim() || `sha256:${await sha256Hex(body)}`;
  const existing = await env.DB.prepare("select event_id from cursor_events where secret_id = ? and event_id = ? limit 1").bind(matchedSecret.id, eventId).first();
  if (existing) return json2({ ok: true, duplicate: true, eventId });
  if (matchedSecret.account_id == null) {
    const allowed = await bumpDailyCount(env, "cursor-events-anonymous", MAX_ANONYMOUS_CURSOR_EVENTS_PER_DAY);
    if (!allowed) {
      return json2({ ok: false, error: "relay busy; try again later" }, { status: 429, headers: { "retry-after": "3600" } });
    }
  }
  const receivedAt = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare(`
      insert or ignore into cursor_events(event_id, event_type, status, agent_id, received_at, body, account_id, secret_id)
      values (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
    eventId,
    eventType,
    status,
    agentId,
    receivedAt,
    rawBody,
    matchedSecret.account_id,
    matchedSecret.id
  ).run();
  await runAfterResponse(ctx, async () => {
    await awaitAllBackgroundTasks([
      env.DB.prepare(`
          delete from cursor_events
           where secret_id = ?
             and event_id not in (
               select event_id from cursor_events
                where secret_id = ?
                order by received_at desc, rowid desc
                limit ?
             )
        `).bind(matchedSecret.id, matchedSecret.id, MAX_CURSOR_STORED_EVENTS_PER_SECRET).run(),
      pruneEventsAfterDelivery(env, "cursor_events")
    ], "cursor_background_task_failed");
  }, "cursor_background_task_failed");
  return json2({ ok: true, duplicate: false, eventId });
}
__name(handleCursorWebhook, "handleCursorWebhook");
function cursorRowToEvent(row) {
  const cursor = `seq:${Math.max(0, Math.trunc(Number(row.event_seq) || 0))}`;
  return {
    cursor,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status,
    agentId: row.agent_id,
    createdAt: row.received_at,
    body: row.body
  };
}
__name(cursorRowToEvent, "cursorRowToEvent");
function nextCursorCloudCursor(rows, fallback) {
  const latest = rows.reduce((max, row) => Math.max(max, Math.trunc(Number(row.event_seq) || 0)), 0);
  return latest > 0 ? `seq:${latest}` : fallback || null;
}
__name(nextCursorCloudCursor, "nextCursorCloudCursor");
async function handleListCursorEvents(request, env) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const auth = await authorizeCursorEventsRead(request, env);
  if (auth instanceof Response) return auth;
  const url = new URL(request.url);
  const limit = parseLimit(url);
  let after = url.searchParams.get("after")?.trim() || "";
  const accountPredicate = auth.accountId ? " and account_id = ?" : auth.secretId ? " and secret_id = ?" : "";
  const accountBinding = auth.accountId ? [auth.accountId] : auth.secretId ? [auth.secretId] : [];
  let rows;
  let cursorExpired = false;
  if (after) {
    const sequenceCursor = parseSequenceCursor(after);
    if (sequenceCursor != null) {
      ({ rows, after } = await readPageAfter(env.DB, "cursor_events", sequenceCursor, env.DB.prepare(`
          select rowid as event_seq, event_id, event_type, status, agent_id, received_at, body
            from cursor_events
           where 1 = 1${accountPredicate} and rowid > ${pageStartSql("cursor_events")}
           order by rowid asc
           limit ?
        `).bind(...accountBinding, sequenceCursor, sequenceCursor, limit)));
    } else {
      const cursor = await env.DB.prepare(`select rowid as event_seq, event_id from cursor_events where 1 = 1${accountPredicate} and event_id = ? limit 1`).bind(...accountBinding, after).first();
      if (cursor) {
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, event_type, status, agent_id, received_at, body
              from cursor_events
             where 1 = 1${accountPredicate} and rowid > ?
             order by rowid asc
             limit ?
          `).bind(...accountBinding, cursor.event_seq, limit).all()).results ?? [];
      } else {
        cursorExpired = true;
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, event_type, status, agent_id, received_at, body
              from cursor_events
             where 1 = 1${accountPredicate}
             order by rowid desc
             limit ?
          `).bind(...accountBinding, limit).all()).results ?? [];
      }
    }
  } else {
    rows = (await env.DB.prepare(`
        select rowid as event_seq, event_id, event_type, status, agent_id, received_at, body
          from cursor_events
         where 1 = 1${accountPredicate}
         order by rowid desc
         limit ?
      `).bind(...accountBinding, limit).all()).results ?? [];
  }
  return json2({
    events: rows.map(cursorRowToEvent),
    nextCursor: nextCursorCloudCursor(rows, after),
    cursorExpired,
    ...auth.secretKnown ? {} : { secretKnown: false }
  });
}
__name(handleListCursorEvents, "handleListCursorEvents");

// src/relay.ts
var GITHUB_REST_API_VERSION = "2026-03-10";
var APP_REPO_LAST_SEEN_REFRESH_MS = 60 * 60 * 1e3;
var MAX_GITHUB_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024;
var GITHUB_AUTH_CACHE_TTL_MS = 5 * 6e4;
var MAX_GITHUB_AUTH_CACHE_ENTRIES = 1e3;
var GITHUB_AUTH_DURABLE_TTL_MS = 60 * 6e4;
var GITHUB_AUTH_DURABLE_STALE_TTL_MS = 24 * 60 * 6e4;
var GITHUB_RATE_LIMIT_FALLBACK_COOLDOWN_MS = 6e4;
var MAX_GITHUB_RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 6e4;
var PROJECT_RELAY_TOKEN_PREFIX = "ade_proj_";
var PROJECT_RELAY_TOKEN_CONTEXT = "ade-github-relay-project";
var githubRepoAccessByTokenHashAndRepo = /* @__PURE__ */ new Map();
var githubRateLimitByTokenHash = /* @__PURE__ */ new Map();
function derLength(length) {
  if (length < 128) return [length];
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 255);
    remaining >>= 8;
  }
  return [128 | bytes.length, ...bytes];
}
__name(derLength, "derLength");
function derEncode(tag2, content) {
  return new Uint8Array([tag2, ...derLength(content.length), ...content]);
}
__name(derEncode, "derEncode");
function wrapPkcs1RsaPrivateKeyAsPkcs8(pkcs1Der) {
  const version = new Uint8Array([2, 1, 0]);
  const rsaAlgorithmIdentifier = new Uint8Array([
    48,
    13,
    6,
    9,
    42,
    134,
    72,
    134,
    247,
    13,
    1,
    1,
    1,
    5,
    0
  ]);
  const privateKey = derEncode(4, pkcs1Der);
  return derEncode(48, new Uint8Array([...version, ...rsaAlgorithmIdentifier, ...privateKey]));
}
__name(wrapPkcs1RsaPrivateKeyAsPkcs8, "wrapPkcs1RsaPrivateKeyAsPkcs8");
function readPrivateKeyDer(privateKey) {
  const normalized = privateKey.replace(/\\n/g, "\n").trim();
  const match = normalized.match(/-----BEGIN ([^-]+)-----([\s\S]+?)-----END \1-----/);
  if (!match) throw new Error("GitHub App private key must be a PEM encoded private key.");
  const label = match[1]?.trim();
  const body = match[2]?.replace(/\s+/g, "") ?? "";
  const der = base64ToBytes(body);
  if (label === "PRIVATE KEY") return der.slice().buffer;
  if (label === "RSA PRIVATE KEY") return wrapPkcs1RsaPrivateKeyAsPkcs8(der).slice().buffer;
  throw new Error("GitHub App private key must be a PKCS#8 or RSA PEM private key.");
}
__name(readPrivateKeyDer, "readPrivateKeyDer");
async function createGitHubAppJwt(appId, privateKey) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    readPrivateKeyDer(privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const nowSeconds = Math.floor(Date.now() / 1e3);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(JSON.stringify({
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: appId
  }));
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder2.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(signature)}`;
}
__name(createGitHubAppJwt, "createGitHubAppJwt");
async function deriveProjectRelayAccessToken(rootToken, projectId) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder2.encode(rootToken.trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder2.encode(`${PROJECT_RELAY_TOKEN_CONTEXT}:${projectId.trim()}`)
  );
  return `${PROJECT_RELAY_TOKEN_PREFIX}${toHex(digest)}`;
}
__name(deriveProjectRelayAccessToken, "deriveProjectRelayAccessToken");
function routeProject(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 4 && parts[0] === "projects" && parts[2] === "github") {
    if (parts[3] === "webhook") return { projectId: decodeURIComponent(parts[1] ?? ""), action: "webhook" };
    if (parts[3] === "events") return { projectId: decodeURIComponent(parts[1] ?? ""), action: "events" };
  }
  if (parts.length === 2 && parts[0] === "github" && parts[1] === "webhook") {
    return { projectId: "github-app", action: "webhook" };
  }
  if (parts.length === 3 && parts[0] === "github" && parts[1] === "webhook") {
    return { projectId: decodeURIComponent(parts[2] ?? ""), action: "webhook" };
  }
  return null;
}
__name(routeProject, "routeProject");
function routeLinearOrganizationEvents(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "linear" || parts[1] !== "orgs" || parts[3] !== "events") {
    return null;
  }
  const organizationId = decodeURIComponent(parts[2] ?? "").trim();
  return organizationId ? { organizationId } : null;
}
__name(routeLinearOrganizationEvents, "routeLinearOrganizationEvents");
function routeLinearOrganizationSubscription(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "linear" || parts[1] !== "orgs" || parts[3] !== "subscribe") {
    return null;
  }
  const organizationId = decodeURIComponent(parts[2] ?? "").trim();
  return organizationId ? { organizationId } : null;
}
__name(routeLinearOrganizationSubscription, "routeLinearOrganizationSubscription");
function routeRepoEvents(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 5 && parts[0] === "github" && parts[1] === "repos" && parts[4] === "events") {
    const owner = decodeURIComponent(parts[2] ?? "").trim();
    const name = decodeURIComponent(parts[3] ?? "").trim();
    if (owner && name) return { owner, name };
  }
  return null;
}
__name(routeRepoEvents, "routeRepoEvents");
function routeRepoSubscription(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 5 && parts[0] === "github" && parts[1] === "repos" && parts[4] === "subscribe") {
    const owner = decodeURIComponent(parts[2] ?? "").trim();
    const name = decodeURIComponent(parts[3] ?? "").trim();
    if (owner && name) return { owner, name };
  }
  return null;
}
__name(routeRepoSubscription, "routeRepoSubscription");
function routeRepoWebhookAdmin(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 6 && parts[0] === "github" && parts[1] === "repos" && parts[4] === "webhook") {
    const owner = decodeURIComponent(parts[2] ?? "").trim();
    const name = decodeURIComponent(parts[3] ?? "").trim();
    if (owner && name && (parts[5] === "heal" || parts[5] === "deliveries")) {
      return { owner, name, action: parts[5] };
    }
  }
  return null;
}
__name(routeRepoWebhookAdmin, "routeRepoWebhookAdmin");
function routeRepoStatus(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 7 && parts[0] === "projects" && parts[2] === "github" && parts[3] === "repos" && parts[6] === "status") {
    const projectId = decodeURIComponent(parts[1] ?? "").trim();
    const owner = decodeURIComponent(parts[4] ?? "").trim();
    const name = decodeURIComponent(parts[5] ?? "").trim();
    if (projectId && owner && name) return { projectId, owner, name };
  }
  if (parts.length === 5 && parts[0] === "github" && parts[1] === "repos" && parts[4] === "status") {
    const owner = decodeURIComponent(parts[2] ?? "").trim();
    const name = decodeURIComponent(parts[3] ?? "").trim();
    if (owner && name) return { projectId: null, owner, name };
  }
  return null;
}
__name(routeRepoStatus, "routeRepoStatus");
var ACCOUNT_MAPPING_VERIFY_TTL_MS = 6 * 60 * 6e4;
var WEBHOOK_HEAL_COOLDOWN_MS = 5 * 6e4;
var lastWebhookHealAtMs = 0;
function installedGitHubRepositoryAccountStatement(env, repo) {
  return env.DB.prepare("select account_id, account_verified_at from github_app_repositories where repository_key = ? and installed = 1 limit 1").bind(`${repo.owner}/${repo.name}`.toLowerCase());
}
__name(installedGitHubRepositoryAccountStatement, "installedGitHubRepositoryAccountStatement");
async function readInstalledGitHubRepositoryAccount(env, repo) {
  return await installedGitHubRepositoryAccountStatement(env, repo).first();
}
__name(readInstalledGitHubRepositoryAccount, "readInstalledGitHubRepositoryAccount");
async function githubRepositoryAccountMatches(env, repo, accountId) {
  const row = await readInstalledGitHubRepositoryAccount(env, repo);
  return row?.account_id === accountId;
}
__name(githubRepositoryAccountMatches, "githubRepositoryAccountMatches");
async function assertProjectRelayAuthorized(request, env, projectId) {
  const rootToken = env.RELAY_ACCESS_TOKEN?.trim();
  if (!rootToken) return json2({ ok: false, error: "relay token is not configured" }, { status: 503 });
  const token = readBearerToken(request) || request.headers.get("x-ade-relay-token")?.trim() || "";
  const expected = await deriveProjectRelayAccessToken(rootToken, projectId);
  if (!constantTimeEqual(token, expected)) {
    return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  return null;
}
__name(assertProjectRelayAuthorized, "assertProjectRelayAuthorized");
function gitHubRepoKey(repo) {
  return `${repo.owner}/${repo.name}`.toLowerCase();
}
__name(gitHubRepoKey, "gitHubRepoKey");
function gitHubRepoAuthCacheKey(tokenHash, repo, level) {
  return `${tokenHash}:${gitHubRepoKey(repo)}:${level}`;
}
__name(gitHubRepoAuthCacheKey, "gitHubRepoAuthCacheKey");
function cacheGitHubRepoAccess(key, verdict, notAfter = Number.POSITIVE_INFINITY) {
  const expiresAt = Math.min(Date.now() + GITHUB_AUTH_CACHE_TTL_MS, notAfter);
  githubRepoAccessByTokenHashAndRepo.set(key, {
    ...verdict,
    expiresAt
  });
  evictExpiredCacheEntries(githubRepoAccessByTokenHashAndRepo, MAX_GITHUB_AUTH_CACHE_ENTRIES);
}
__name(cacheGitHubRepoAccess, "cacheGitHubRepoAccess");
function gitHubRepoAccessStatusFor(verdict, level) {
  if (verdict.verdict === "allow") return { authorized: true, repositoryId: verdict.repositoryId };
  return {
    authorized: false,
    response: verdict.denyMessage ? json2({ ok: false, error: verdict.denyMessage }, { status: verdict.denyStatus }) : insufficientRepoPermissionResponse(level)
  };
}
__name(gitHubRepoAccessStatusFor, "gitHubRepoAccessStatusFor");
async function readDurableGitHubRepoAccess(env, cacheKey) {
  let row = null;
  try {
    row = await env.DB.prepare(`
        select repository_id, fresh_until, stale_until
          from github_repo_auth_cache
         where cache_key = ?
         limit 1
      `).bind(cacheKey).first();
  } catch {
    return null;
  }
  if (!row) return null;
  const freshUntil = Date.parse(row.fresh_until);
  const staleUntil = Date.parse(row.stale_until);
  if (!Number.isFinite(freshUntil) || !Number.isFinite(staleUntil)) return null;
  return {
    repositoryId: row.repository_id == null ? null : Math.trunc(Number(row.repository_id)),
    freshUntil,
    staleUntil
  };
}
__name(readDurableGitHubRepoAccess, "readDurableGitHubRepoAccess");
async function recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, verdict) {
  if (!cacheKey || !tokenHash) return;
  if (verdict.verdict !== "allow") {
    await deleteDurableGitHubRepoAccess(env, tokenHash, repo);
    cacheGitHubRepoAccess(cacheKey, verdict);
    return;
  }
  cacheGitHubRepoAccess(cacheKey, verdict);
  const now = Date.now();
  try {
    await env.DB.prepare(`
        insert into github_repo_auth_cache(
          cache_key, token_hash, repository_key, access_level, repository_id,
          verified_at, fresh_until, stale_until
        ) values (?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(cache_key) do update set
          repository_id = excluded.repository_id,
          verified_at = excluded.verified_at,
          fresh_until = excluded.fresh_until,
          stale_until = excluded.stale_until
      `).bind(
      cacheKey,
      tokenHash,
      gitHubRepoKey(repo),
      level,
      verdict.repositoryId,
      new Date(now).toISOString(),
      new Date(now + GITHUB_AUTH_DURABLE_TTL_MS).toISOString(),
      new Date(now + GITHUB_AUTH_DURABLE_STALE_TTL_MS).toISOString()
    ).run();
  } catch {
  }
}
__name(recordGitHubRepoAccessVerdict, "recordGitHubRepoAccessVerdict");
async function deleteDurableGitHubRepoAccess(env, tokenHash, repo) {
  const repositoryKey = gitHubRepoKey(repo);
  const prefix = `${tokenHash}:${repositoryKey}:`;
  for (const key of [...githubRepoAccessByTokenHashAndRepo.keys()]) {
    if (key.startsWith(prefix)) githubRepoAccessByTokenHashAndRepo.delete(key);
  }
  try {
    await env.DB.prepare("delete from github_repo_auth_cache where token_hash = ? and repository_key = ?").bind(tokenHash, repositoryKey).run();
  } catch {
  }
}
__name(deleteDurableGitHubRepoAccess, "deleteDurableGitHubRepoAccess");
async function purgeGitHubRepoAccessForToken(env, tokenHash) {
  const prefix = `${tokenHash}:`;
  for (const key of [...githubRepoAccessByTokenHashAndRepo.keys()]) {
    if (key.startsWith(prefix)) githubRepoAccessByTokenHashAndRepo.delete(key);
  }
  try {
    await env.DB.prepare("delete from github_repo_auth_cache where token_hash = ?").bind(tokenHash).run();
  } catch {
  }
}
__name(purgeGitHubRepoAccessForToken, "purgeGitHubRepoAccessForToken");
function readPositiveIntegerHeader(response, name) {
  const raw = response.headers.get(name)?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}
__name(readPositiveIntegerHeader, "readPositiveIntegerHeader");
function readGitHubRateLimit(response, payload) {
  if (response.ok || response.status !== 403 && response.status !== 429) {
    return { rateLimited: false, rateLimitResetAt: null };
  }
  const remaining = response.headers.get("x-ratelimit-remaining")?.trim() ?? "";
  const retryAfterSeconds = readPositiveIntegerHeader(response, "retry-after");
  const message2 = readString(payload, "message");
  const rateLimited = response.status === 429 || remaining === "0" || retryAfterSeconds != null || /rate limit|too many requests|abuse detection/i.test(message2);
  if (!rateLimited) return { rateLimited: false, rateLimitResetAt: null };
  if (retryAfterSeconds != null) {
    return { rateLimited: true, rateLimitResetAt: Date.now() + retryAfterSeconds * 1e3 };
  }
  const resetSeconds = readPositiveIntegerHeader(response, "x-ratelimit-reset");
  if (resetSeconds != null) return { rateLimited: true, rateLimitResetAt: resetSeconds * 1e3 };
  return { rateLimited: true, rateLimitResetAt: null };
}
__name(readGitHubRateLimit, "readGitHubRateLimit");
async function gitHubVerificationCooldownUntil(env, tokenHash) {
  const now = Date.now();
  const local = githubRateLimitByTokenHash.get(tokenHash);
  if (local) {
    if (local.expiresAt > now) return local.expiresAt;
    githubRateLimitByTokenHash.delete(tokenHash);
  }
  let row = null;
  try {
    row = await env.DB.prepare("select reset_at from github_token_rate_limits where token_hash = ? limit 1").bind(tokenHash).first();
  } catch {
    return 0;
  }
  const resetAt = row ? Date.parse(row.reset_at) : Number.NaN;
  if (!Number.isFinite(resetAt) || resetAt <= now) return 0;
  githubRateLimitByTokenHash.set(tokenHash, { expiresAt: resetAt });
  evictExpiredCacheEntries(githubRateLimitByTokenHash, MAX_GITHUB_AUTH_CACHE_ENTRIES);
  return resetAt;
}
__name(gitHubVerificationCooldownUntil, "gitHubVerificationCooldownUntil");
async function rememberGitHubRateLimit(env, tokenHash, resetAt) {
  const now = Date.now();
  if (!tokenHash) {
    return resetAt != null && Number.isFinite(resetAt) ? resetAt : now + GITHUB_RATE_LIMIT_FALLBACK_COOLDOWN_MS;
  }
  const requested = resetAt != null && Number.isFinite(resetAt) ? resetAt : now + GITHUB_RATE_LIMIT_FALLBACK_COOLDOWN_MS;
  const clamped = Math.min(
    Math.max(requested, now + GITHUB_RATE_LIMIT_FALLBACK_COOLDOWN_MS),
    now + MAX_GITHUB_RATE_LIMIT_COOLDOWN_MS
  );
  githubRateLimitByTokenHash.set(tokenHash, { expiresAt: clamped });
  evictExpiredCacheEntries(githubRateLimitByTokenHash, MAX_GITHUB_AUTH_CACHE_ENTRIES);
  try {
    await env.DB.prepare(`
        insert into github_token_rate_limits(token_hash, reset_at, observed_at)
        values (?, ?, ?)
        on conflict(token_hash) do update set
          reset_at = excluded.reset_at,
          observed_at = excluded.observed_at
      `).bind(tokenHash, new Date(clamped).toISOString(), new Date(now).toISOString()).run();
  } catch {
  }
  return clamped;
}
__name(rememberGitHubRateLimit, "rememberGitHubRateLimit");
function rateLimitedRepoAccessResponse(cooldownUntil) {
  const retryAfterSeconds = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1e3));
  return json2(
    { ok: false, error: "GitHub is rate limiting DAEX's repository access checks. Try again shortly." },
    { status: 403, headers: { "retry-after": String(retryAfterSeconds) } }
  );
}
__name(rateLimitedRepoAccessResponse, "rateLimitedRepoAccessResponse");
async function serveStaleOrDenyUnderRateLimit(durable, repo, cooldownUntil) {
  const now = Date.now();
  if (durable && durable.staleUntil > now) {
    console.warn(JSON.stringify({
      kind: "github_repo_auth_stale_served",
      repoHash: (await sha256Hex(gitHubRepoKey(repo))).slice(0, 12),
      reason: "github_rate_limited",
      staleForMs: Math.max(0, now - durable.freshUntil)
    }));
    return { authorized: true, repositoryId: durable.repositoryId };
  }
  return { authorized: false, response: rateLimitedRepoAccessResponse(cooldownUntil) };
}
__name(serveStaleOrDenyUnderRateLimit, "serveStaleOrDenyUnderRateLimit");
async function assertGitHubRepoAuthorized(request, env, repo, level = "write") {
  const token = readBearerToken(request);
  if (!token) {
    return {
      authorized: false,
      response: json2({ ok: false, error: "GitHub auth token is required" }, { status: 401 })
    };
  }
  if (await hasValidBearerAccountToken(request, env)) {
    return {
      authorized: false,
      response: json2({ ok: false, error: "GitHub auth token is required" }, { status: 401 })
    };
  }
  const tokenHash = level === "write" ? await sha256Hex(token) : null;
  const cacheKey = tokenHash ? gitHubRepoAuthCacheKey(tokenHash, repo, level) : null;
  if (cacheKey) {
    const cached = githubRepoAccessByTokenHashAndRepo.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return gitHubRepoAccessStatusFor(cached, level);
    if (cached) githubRepoAccessByTokenHashAndRepo.delete(cacheKey);
  }
  const durable = cacheKey ? await readDurableGitHubRepoAccess(env, cacheKey) : null;
  if (durable && durable.freshUntil > Date.now()) {
    if (cacheKey) {
      cacheGitHubRepoAccess(cacheKey, { verdict: "allow", repositoryId: durable.repositoryId }, durable.freshUntil);
    }
    return { authorized: true, repositoryId: durable.repositoryId };
  }
  const cooldownUntil = tokenHash ? await gitHubVerificationCooldownUntil(env, tokenHash) : 0;
  if (cooldownUntil > Date.now()) {
    return await serveStaleOrDenyUnderRateLimit(durable, repo, cooldownUntil);
  }
  const apiBaseUrl = (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  const repoResponse = await fetchGitHubApiJson(
    apiBaseUrl,
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
    token
  );
  if (repoResponse.rateLimited) {
    const cooldown = await rememberGitHubRateLimit(env, tokenHash, repoResponse.rateLimitResetAt);
    return await serveStaleOrDenyUnderRateLimit(durable, repo, cooldown);
  }
  if (repoResponse.status === 401) {
    if (tokenHash) await purgeGitHubRepoAccessForToken(env, tokenHash);
    return {
      authorized: false,
      response: revokedCredentialResponse(readString(repoResponse.payload, "message"))
    };
  }
  if (repoResponse.ok) {
    const repositoryId = readRepositoryId(repoResponse.payload);
    const permissions = readNested(repoResponse.payload, "permissions");
    if (permissions) {
      if (repoPermissionsAllowAccess(permissions, level)) {
        await recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, {
          verdict: "allow",
          repositoryId
        });
        return { authorized: true, repositoryId };
      }
      await recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, {
        verdict: "deny",
        denyStatus: 403,
        denyMessage: null
      });
      return {
        authorized: false,
        response: insufficientRepoPermissionResponse(level)
      };
    }
    const fallback = await fetchAuthenticatedUserRepoPermission(apiBaseUrl, token, repo, level);
    if (fallback.outcome === "authorized") {
      await recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, {
        verdict: "allow",
        repositoryId
      });
      return { authorized: true, repositoryId };
    }
    if (fallback.outcome === "rate_limited") {
      const cooldown = await rememberGitHubRateLimit(env, tokenHash, fallback.rateLimitResetAt);
      return await serveStaleOrDenyUnderRateLimit(durable, repo, cooldown);
    }
    if (fallback.outcome === "revoked") {
      if (tokenHash) await purgeGitHubRepoAccessForToken(env, tokenHash);
      return { authorized: false, response: revokedCredentialResponse("") };
    }
    if (fallback.outcome === "unavailable") {
      return { authorized: false, response: unverifiedRepoAccessResponse() };
    }
    await recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, {
      verdict: "deny",
      denyStatus: 403,
      denyMessage: null
    });
    return {
      authorized: false,
      response: insufficientRepoPermissionResponse(level)
    };
  }
  const message2 = readString(repoResponse.payload, "message") || `GitHub repo access check failed with HTTP ${repoResponse.status}.`;
  const status = repoResponse.status === 404 ? 404 : 403;
  if (repoResponse.status === 403 || repoResponse.status === 404) {
    await recordGitHubRepoAccessVerdict(env, cacheKey, tokenHash, repo, level, {
      verdict: "deny",
      denyStatus: status,
      denyMessage: message2
    });
  }
  return {
    authorized: false,
    response: json2({ ok: false, error: message2 }, { status })
  };
}
__name(assertGitHubRepoAuthorized, "assertGitHubRepoAuthorized");
async function fetchGitHubApiJson(apiBaseUrl, path, token) {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "DAEX GitHub Webhook Relay",
      "x-github-api-version": GITHUB_REST_API_VERSION
    }
  });
  const payload = await response.json().catch(() => ({}));
  const normalized = isRecord(payload) ? payload : {};
  return {
    status: response.status,
    ok: response.ok,
    payload: normalized,
    ...readGitHubRateLimit(response, normalized)
  };
}
__name(fetchGitHubApiJson, "fetchGitHubApiJson");
function readRepositoryId(payload) {
  const raw = Number(payload.id);
  return Number.isFinite(raw) ? Math.trunc(raw) : null;
}
__name(readRepositoryId, "readRepositoryId");
function repoPermissionsAllowAccess(permissions, level) {
  if (level === "admin") return readBoolean(permissions, "admin") === true;
  return readBoolean(permissions, "admin") === true || readBoolean(permissions, "push") === true || readBoolean(permissions, "maintain") === true;
}
__name(repoPermissionsAllowAccess, "repoPermissionsAllowAccess");
function collaboratorPermissionAllowsAccess(permission, level) {
  const normalized = permission.trim().toLowerCase();
  if (level === "admin") return normalized === "admin";
  return normalized === "admin" || normalized === "write" || normalized === "maintain";
}
__name(collaboratorPermissionAllowsAccess, "collaboratorPermissionAllowsAccess");
function revokedCredentialResponse(message2) {
  return json2({ ok: false, error: message2 || "Bad credentials" }, { status: 403 });
}
__name(revokedCredentialResponse, "revokedCredentialResponse");
function unverifiedRepoAccessResponse() {
  return json2(
    { ok: false, error: "GitHub could not confirm repository access right now. Try again shortly." },
    { status: 403 }
  );
}
__name(unverifiedRepoAccessResponse, "unverifiedRepoAccessResponse");
function insufficientRepoPermissionResponse(level) {
  const error2 = level === "admin" ? "GitHub token must have admin access to manage the DAEX webhook for this repository." : "GitHub token must have push/write, maintain, or admin access to read DAEX webhook deliveries for this repository.";
  return json2({ ok: false, error: error2 }, { status: 403 });
}
__name(insufficientRepoPermissionResponse, "insufficientRepoPermissionResponse");
function fallbackOutcomeForFailedCall(status) {
  if (status === 401) return "revoked";
  return status === 403 || status === 404 ? "denied" : "unavailable";
}
__name(fallbackOutcomeForFailedCall, "fallbackOutcomeForFailedCall");
async function fetchAuthenticatedUserRepoPermission(apiBaseUrl, token, repo, level) {
  const userResponse = await fetchGitHubApiJson(apiBaseUrl, "/user", token);
  if (userResponse.rateLimited) {
    return { outcome: "rate_limited", rateLimitResetAt: userResponse.rateLimitResetAt };
  }
  if (!userResponse.ok) {
    return { outcome: fallbackOutcomeForFailedCall(userResponse.status), rateLimitResetAt: null };
  }
  const login = readString(userResponse.payload, "login");
  if (!login) return { outcome: "unavailable", rateLimitResetAt: null };
  const permissionResponse = await fetchGitHubApiJson(
    apiBaseUrl,
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/collaborators/${encodeURIComponent(login)}/permission`,
    token
  );
  if (permissionResponse.rateLimited) {
    return { outcome: "rate_limited", rateLimitResetAt: permissionResponse.rateLimitResetAt };
  }
  if (!permissionResponse.ok) {
    return { outcome: fallbackOutcomeForFailedCall(permissionResponse.status), rateLimitResetAt: null };
  }
  const permission = readString(permissionResponse.payload, "permission");
  if (!permission) return { outcome: "unavailable", rateLimitResetAt: null };
  return {
    outcome: collaboratorPermissionAllowsAccess(permission, level) ? "authorized" : "denied",
    rateLimitResetAt: null
  };
}
__name(fetchAuthenticatedUserRepoPermission, "fetchAuthenticatedUserRepoPermission");
function repositoryFullName(payload) {
  const repository = readNested(payload, "repository");
  const fullName = readString(repository, "full_name");
  if (fullName) return fullName;
  const owner = readString(readNested(repository, "owner"), "login");
  const name = readString(repository, "name");
  return owner && name ? `${owner}/${name}` : null;
}
__name(repositoryFullName, "repositoryFullName");
function installationId(payload) {
  const raw = readNested(payload, "installation")?.id;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : null;
}
__name(installationId, "installationId");
function repositorySelection(payload) {
  const raw = readString(readNested(payload, "installation"), "repository_selection") || readString(payload, "repository_selection");
  return raw === "all" || raw === "selected" ? raw : "unknown";
}
__name(repositorySelection, "repositorySelection");
function repositoryRefFromRecord(record, fallbackOwner = "") {
  const fullName = readString(record, "full_name");
  if (fullName.includes("/")) {
    const [owner2, name2] = fullName.split("/");
    if (owner2?.trim() && name2?.trim()) {
      return {
        owner: owner2.trim(),
        name: name2.trim(),
        fullName: `${owner2.trim()}/${name2.trim()}`,
        key: `${owner2.trim()}/${name2.trim()}`.toLowerCase()
      };
    }
  }
  const owner = readString(readNested(record, "owner"), "login") || fallbackOwner;
  const name = readString(record, "name");
  if (!owner || !name) return null;
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    key: `${owner}/${name}`.toLowerCase()
  };
}
__name(repositoryRefFromRecord, "repositoryRefFromRecord");
function repositoryRefFromPayload(payload) {
  const repository = readNested(payload, "repository");
  return repository ? repositoryRefFromRecord(repository) : null;
}
__name(repositoryRefFromPayload, "repositoryRefFromPayload");
function accountOwner(payload) {
  return readString(readNested(payload, "account"), "login") || readString(readNested(readNested(payload, "installation"), "account"), "login") || "";
}
__name(accountOwner, "accountOwner");
function repositoryRefsFromArray(value, fallbackOwner = "") {
  if (!Array.isArray(value)) return [];
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const ref = repositoryRefFromRecord(entry, fallbackOwner);
    if (!ref || seen.has(ref.key)) continue;
    seen.add(ref.key);
    refs.push(ref);
  }
  return refs;
}
__name(repositoryRefsFromArray, "repositoryRefsFromArray");
function parseHookEvents(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((event) => typeof event === "string").map((event) => event.trim()).filter(Boolean);
  } catch {
    return [];
  }
}
__name(parseHookEvents, "parseHookEvents");
async function readWebhookEventDiagnostics(env) {
  const ping = await env.DB.prepare(`
      select json_extract(payload_json, '$.hook.events') as hook_events_json,
             received_at
        from github_events
       where github_event = 'ping'
       order by received_at desc
       limit 1
    `).first();
  const meta = await env.DB.prepare(`
      select payload_json, received_at
        from github_events
       where github_event = 'meta'
       order by received_at desc
       limit 1
    `).first();
  let webhookState = ping ? "active" : "unknown";
  let webhookLastSeenAt = ping?.received_at ?? null;
  if (meta) {
    let action = "";
    try {
      const parsed = JSON.parse(meta.payload_json);
      if (isRecord(parsed)) action = readString(parsed, "action");
    } catch {
      action = "";
    }
    if (action === "deleted" && (!ping || meta.received_at >= ping.received_at)) {
      webhookState = "deleted";
      webhookLastSeenAt = meta.received_at;
    }
  }
  const webhookEvents = parseHookEvents(ping?.hook_events_json ?? null);
  return {
    webhookEvents,
    // GitHub's install-status events are default GitHub App events and are not
    // shown in the selectable hook.events list, so absence here is not a setup
    // error. Keep the field for future diagnostics without flagging false gaps.
    missingWebhookEvents: [],
    webhookState,
    webhookLastSeenAt
  };
}
__name(readWebhookEventDiagnostics, "readWebhookEventDiagnostics");
async function upsertAppRepository(env, repo, args) {
  await env.DB.prepare(`
      insert into github_app_repositories(
        repository_key, repository_full_name, owner, name, installation_id,
        repository_selection, installed, last_seen_at, removed_at, source_event
      ) values (?, ?, ?, ?, ?, ?, 1, ?, null, ?)
      on conflict(repository_key) do update set
        repository_full_name = excluded.repository_full_name,
        owner = excluded.owner,
        name = excluded.name,
        installation_id = coalesce(excluded.installation_id, github_app_repositories.installation_id),
        repository_selection = excluded.repository_selection,
        installed = 1,
        last_seen_at = excluded.last_seen_at,
        removed_at = null,
        source_event = excluded.source_event
    `).bind(
    repo.key,
    repo.fullName,
    repo.owner,
    repo.name,
    args.installationId,
    args.repositorySelection,
    args.seenAt,
    args.sourceEvent
  ).run();
}
__name(upsertAppRepository, "upsertAppRepository");
async function associateGitHubRepositoryWithAccount(env, repositoryKey, repositoryFullName2, accountId) {
  const verifiedAt = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare("update github_app_repositories set account_id = ?, account_verified_at = ?, unlinked_account_id = null where repository_key = ? and account_id is null and (unlinked_account_id is null or unlinked_account_id <> ?)").bind(accountId, verifiedAt, repositoryKey, accountId).run();
  const mapping = await env.DB.prepare("select account_id from github_app_repositories where repository_key = ? limit 1").bind(repositoryKey).first();
  if (mapping?.account_id !== accountId) return false;
  await env.DB.prepare(`
      update github_events
         set account_id = ?
       where repository_full_name = ? collate nocase
         and account_id is null
         and exists (
           select 1
             from github_app_repositories
            where repository_key = ? and account_id = ?
         )
    `).bind(accountId, repositoryFullName2, repositoryKey, accountId).run();
  return true;
}
__name(associateGitHubRepositoryWithAccount, "associateGitHubRepositoryWithAccount");
function gitHubAppApiConfigured(env) {
  return Boolean(env.GITHUB_APP_ID?.trim() && env.GITHUB_APP_PRIVATE_KEY?.trim());
}
__name(gitHubAppApiConfigured, "gitHubAppApiConfigured");
async function fetchGitHubAppApiStatus(env, repo) {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKey) {
    if (appId || privateKey) deliveryFailed("github", "configure", "invalid_config", "none");
    return { configured: false };
  }
  let jwt;
  try {
    jwt = await createGitHubAppJwt(appId, privateKey);
  } catch (error2) {
    deliveryFailed("github", "sign", "invalid_config", "none");
    return {
      configured: true,
      installed: false,
      error: `GitHub App JWT could not be created: ${error2 instanceof Error ? error2.message : String(error2)}`
    };
  }
  const apiBaseUrl = (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  const url = `${apiBaseUrl}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/installation`;
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "DAEX GitHub Webhook Relay",
      "x-github-api-version": GITHUB_REST_API_VERSION
    }
  });
  if (response.status === 404) {
    return { configured: true, installed: false, error: null };
  }
  if (!response.ok) {
    return {
      configured: true,
      installed: false,
      error: `GitHub App installation check failed with HTTP ${response.status}.`
    };
  }
  const payload = await response.json();
  const installationId2 = Number(payload.id);
  const selection = payload.repository_selection === "all" || payload.repository_selection === "selected" ? payload.repository_selection : "unknown";
  return {
    configured: true,
    installed: true,
    installationId: Number.isFinite(installationId2) ? Math.trunc(installationId2) : null,
    repositorySelection: selection
  };
}
__name(fetchGitHubAppApiStatus, "fetchGitHubAppApiStatus");
async function markAppRepositoryRemoved(env, repo, args) {
  await env.DB.prepare(`
      insert into github_app_repositories(
        repository_key, repository_full_name, owner, name, installation_id,
        repository_selection, installed, last_seen_at, removed_at, source_event
      ) values (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      on conflict(repository_key) do update set
        repository_full_name = excluded.repository_full_name,
        owner = excluded.owner,
        name = excluded.name,
        installation_id = coalesce(excluded.installation_id, github_app_repositories.installation_id),
        repository_selection = excluded.repository_selection,
        installed = 0,
        last_seen_at = excluded.last_seen_at,
        removed_at = excluded.removed_at,
        source_event = excluded.source_event
    `).bind(
    repo.key,
    repo.fullName,
    repo.owner,
    repo.name,
    args.installationId,
    args.repositorySelection,
    args.seenAt,
    args.seenAt,
    args.sourceEvent
  ).run();
}
__name(markAppRepositoryRemoved, "markAppRepositoryRemoved");
async function markInstallationRemoved(env, installId, seenAt, sourceEvent) {
  await env.DB.prepare(`
      update github_app_repositories
         set installed = 0,
             last_seen_at = ?,
             removed_at = ?,
             source_event = ?
       where installation_id = ?
    `).bind(seenAt, seenAt, sourceEvent, installId).run();
}
__name(markInstallationRemoved, "markInstallationRemoved");
async function updateAppRepositoryStatus(env, githubEvent, payload, seenAt, existingAppRepo) {
  const installId = installationId(payload);
  const selection = repositorySelection(payload);
  const action = readString(payload, "action");
  if (githubEvent === "installation") {
    const repos = repositoryRefsFromArray(payload.repositories, accountOwner(payload));
    if (action === "deleted") {
      if (repos.length > 0) {
        await Promise.all(repos.map((repo2) => markAppRepositoryRemoved(env, repo2, {
          installationId: installId,
          repositorySelection: selection,
          sourceEvent: githubEvent,
          seenAt
        })));
      } else if (installId != null) {
        await markInstallationRemoved(env, installId, seenAt, githubEvent);
      }
      return;
    }
    if (repos.length > 0) {
      await Promise.all(repos.map((repo2) => upsertAppRepository(env, repo2, {
        installationId: installId,
        repositorySelection: selection,
        sourceEvent: githubEvent,
        seenAt
      })));
    }
    return;
  }
  if (githubEvent === "installation_repositories") {
    const owner = accountOwner(payload);
    const added = repositoryRefsFromArray(payload.repositories_added, owner);
    const removed = repositoryRefsFromArray(payload.repositories_removed, owner);
    await Promise.all([
      ...added.map((repo2) => upsertAppRepository(env, repo2, {
        installationId: installId,
        repositorySelection: selection,
        sourceEvent: githubEvent,
        seenAt
      })),
      ...removed.map((repo2) => markAppRepositoryRemoved(env, repo2, {
        installationId: installId,
        repositorySelection: selection,
        sourceEvent: githubEvent,
        seenAt
      }))
    ]);
    return;
  }
  const repo = repositoryRefFromPayload(payload);
  if (repo && installId != null) {
    if (existingAppRepo && existingAppRepo.installed === 1 && !existingAppRepo.removed_at && existingAppRepo.installation_id === installId && existingAppRepo.last_seen_at) {
      const lastSeenMs = Date.parse(existingAppRepo.last_seen_at);
      if (Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs < APP_REPO_LAST_SEEN_REFRESH_MS) {
        return;
      }
    }
    await upsertAppRepository(env, repo, {
      installationId: installId,
      repositorySelection: selection,
      sourceEvent: githubEvent,
      seenAt
    });
  }
}
__name(updateAppRepositoryStatus, "updateAppRepositoryStatus");
function summarizeGitHubEvent(githubEvent, payload) {
  const action = readString(payload, "action");
  const repo = repositoryFullName(payload);
  const pr = readNested(payload, "pull_request");
  const issue = readNested(payload, "issue");
  const subject = pr ?? issue;
  const number = Number(subject?.number);
  const title = readString(subject, "title");
  return [
    `GitHub ${githubEvent}`,
    action,
    repo,
    Number.isFinite(number) ? `#${number}` : "",
    title
  ].filter(Boolean).join(" \xB7 ");
}
__name(summarizeGitHubEvent, "summarizeGitHubEvent");
var KEPT_REPOSITORY = {
  id: true,
  name: true,
  full_name: true,
  default_branch: true,
  private: true,
  owner: { login: true }
};
var KEPT_PULL_BRANCH = { ref: true, sha: true, repo: { id: true, name: true } };
var KEPT_PULL_REQUESTS = [{ number: true, head: KEPT_PULL_BRANCH, base: KEPT_PULL_BRANCH }];
var KEPT_APP = { id: true, slug: true, name: true };
var KEPT_CHECK_SUITE = {
  id: true,
  head_branch: true,
  head_sha: true,
  status: true,
  conclusion: true,
  pull_requests: KEPT_PULL_REQUESTS
};
var KEPT_DELIVERY = { action: true, installation: true, repository: KEPT_REPOSITORY };
var KEPT_GITHUB_FIELDS = {
  workflow_run: {
    ...KEPT_DELIVERY,
    workflow: { id: true, name: true, path: true },
    workflow_run: {
      id: true,
      run_number: true,
      run_attempt: true,
      name: true,
      display_title: true,
      path: true,
      event: true,
      status: true,
      conclusion: true,
      workflow_id: true,
      check_suite_id: true,
      head_branch: true,
      head_sha: true,
      html_url: true,
      created_at: true,
      updated_at: true,
      run_started_at: true,
      actor: { login: true },
      triggering_actor: { login: true },
      head_repository: { full_name: true },
      pull_requests: KEPT_PULL_REQUESTS
    }
  },
  check_run: {
    ...KEPT_DELIVERY,
    check_run: {
      id: true,
      name: true,
      head_sha: true,
      status: true,
      conclusion: true,
      html_url: true,
      details_url: true,
      started_at: true,
      completed_at: true,
      app: KEPT_APP,
      check_suite: KEPT_CHECK_SUITE,
      pull_requests: KEPT_PULL_REQUESTS
    }
  },
  check_suite: {
    ...KEPT_DELIVERY,
    check_suite: { ...KEPT_CHECK_SUITE, created_at: true, updated_at: true, app: KEPT_APP }
  },
  status: {
    ...KEPT_DELIVERY,
    id: true,
    sha: true,
    name: true,
    context: true,
    state: true,
    description: true,
    target_url: true,
    created_at: true,
    updated_at: true,
    branches: [{ name: true }]
  }
};
function keepFields(value, kept) {
  if (kept === true) return value;
  if (Array.isArray(kept)) return Array.isArray(value) ? value.map((entry) => keepFields(entry, kept[0])) : value;
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(kept).filter(([field]) => value[field] !== void 0).map(([field, nested]) => [field, keepFields(value[field], nested)])
  );
}
__name(keepFields, "keepFields");
function slimGitHubPayloadForStorage(githubEvent, payload) {
  const kept = Object.hasOwn(KEPT_GITHUB_FIELDS, githubEvent) ? KEPT_GITHUB_FIELDS[githubEvent] : void 0;
  return kept ? keepFields(payload, kept) : payload;
}
__name(slimGitHubPayloadForStorage, "slimGitHubPayloadForStorage");
async function pruneOldEvents(env) {
  if (!await pruneEventsAfterDelivery(env, "github_events")) return;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  try {
    await env.DB.prepare("delete from github_repo_auth_cache where stale_until < ?").bind(now).run();
    await env.DB.prepare("delete from github_token_rate_limits where reset_at < ?").bind(now).run();
  } catch {
  }
}
__name(pruneOldEvents, "pruneOldEvents");
function repoEventsObject(env, repoFullName) {
  const id2 = env.REPO_EVENTS.idFromName(repoFullName.toLowerCase());
  return env.REPO_EVENTS.get(id2);
}
__name(repoEventsObject, "repoEventsObject");
async function notifyRepoEvents(env, repoFullName) {
  const stub = repoEventsObject(env, repoFullName);
  const response = await stub.fetch("https://repo-events.internal/notify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: repoFullName })
  });
  if (!response.ok) throw new Error(`Repo events Durable Object returned HTTP ${response.status}`);
}
__name(notifyRepoEvents, "notifyRepoEvents");
async function handleGitHubWebhook(request, env, projectId, ctx) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const webhookSecret = String(env.GITHUB_WEBHOOK_SECRET ?? "").trim();
  if (!webhookSecret) {
    deliveryFailed("github", "configure", "unconfigured", "none");
    return json2({ ok: false, error: "GitHub webhook secret is not configured" }, { status: 503 });
  }
  const githubEvent = request.headers.get("x-github-event")?.trim() || "";
  const githubDelivery = request.headers.get("x-github-delivery")?.trim() || "";
  if (!githubEvent) return json2({ ok: false, error: "missing x-github-event" }, { status: 400 });
  const signature = request.headers.get("x-hub-signature-256")?.trim() || "";
  if (!hasValidGitHubSignatureShape(signature)) {
    return json2({ ok: false, error: "missing or invalid signature" }, { status: 401 });
  }
  if (contentLengthExceedsLimit(request.headers, MAX_GITHUB_WEBHOOK_BODY_BYTES)) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const body = await readBodyWithinLimit(request, MAX_GITHUB_WEBHOOK_BODY_BYTES);
  if (!body) {
    return json2({ ok: false, error: "payload too large" }, { status: 413 });
  }
  const verified = await verifyGitHubSignature(webhookSecret, body, signature);
  if (!verified) return json2({ ok: false, error: "signature mismatch" }, { status: 401 });
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json2({ ok: false, error: "invalid json" }, { status: 400 });
  }
  if (!isRecord(payload)) return json2({ ok: false, error: "payload must be an object" }, { status: 400 });
  const payloadJson = JSON.stringify(slimGitHubPayloadForStorage(githubEvent, payload));
  const repoFullName = repositoryFullName(payload);
  const eventId = githubDelivery || `sha256:${(await sha256Hex(`${githubEvent}:${JSON.stringify(payload)}`)).slice(0, 32)}`;
  const [existing, appRepo] = await Promise.all([
    env.DB.prepare("select event_id from github_events where project_id = ? and event_id = ? limit 1").bind(projectId, eventId).first(),
    repoFullName ? env.DB.prepare("select account_id, installed, installation_id, removed_at, last_seen_at from github_app_repositories where repository_key = ? limit 1").bind(repoFullName.toLowerCase()).first() : Promise.resolve(null)
  ]);
  if (existing) return json2({ ok: true, duplicate: true, eventId }, { status: 202 });
  const receivedAt = (/* @__PURE__ */ new Date()).toISOString();
  const insertResult = await insertGitHubEvent(env, env.DB.prepare(`
      insert or ignore into github_events(
        project_id, event_id, github_event, github_delivery, repository_full_name,
        installation_id, summary, payload_json, received_at, account_id
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
    projectId,
    eventId,
    githubEvent,
    githubDelivery || null,
    repoFullName,
    installationId(payload),
    summarizeGitHubEvent(githubEvent, payload),
    payloadJson,
    receivedAt,
    appRepo?.account_id ?? null
  ), payloadJson);
  if ((insertResult.meta?.changes ?? 1) === 0) {
    return json2({ ok: true, duplicate: true, eventId }, { status: 202 });
  }
  const isInstallationLifecycleEvent = githubEvent === "installation" || githubEvent === "installation_repositories";
  if (isInstallationLifecycleEvent) {
    await updateAppRepositoryStatus(env, githubEvent, payload, receivedAt, appRepo);
  }
  const repoTopic = githubRepoTopic(repoFullName);
  await runAfterResponse(ctx, async () => {
    const tasks = [];
    if (repoFullName) {
      tasks.push(
        notifyRepoEvents(env, repoFullName).catch(async (error2) => {
          console.warn(JSON.stringify({
            kind: "github_repo_notify_failed",
            repoHash: (await sha256Hex(repoFullName)).slice(0, 12),
            error: error2 instanceof Error ? error2.message : String(error2)
          }));
        })
      );
    }
    if (!isInstallationLifecycleEvent) {
      tasks.push(updateAppRepositoryStatus(env, githubEvent, payload, receivedAt, appRepo));
    }
    tasks.push(pruneOldEvents(env));
    if (repoTopic) {
      tasks.push(wakeCloudComputersForTopics(env, [{ topic: repoTopic, facts: githubEventFacts(githubEvent, payload) }]));
    }
    await awaitAllBackgroundTasks(tasks, "github_background_task_failed");
  }, "github_background_task_failed");
  return json2({ ok: true, duplicate: false, eventId }, { status: 202 });
}
__name(handleGitHubWebhook, "handleGitHubWebhook");
function rowToEvent(row) {
  let payload = {};
  try {
    const parsed = JSON.parse(row.payload_json);
    if (isRecord(parsed)) payload = parsed;
  } catch {
    payload = {};
  }
  const cursor = `seq:${Math.max(0, Math.trunc(Number(row.event_seq) || 0))}`;
  return {
    cursor,
    eventId: row.event_id,
    githubEvent: row.github_event,
    githubDelivery: row.github_delivery,
    repo: row.repository_full_name,
    summary: row.summary,
    createdAt: row.received_at,
    payload
  };
}
__name(rowToEvent, "rowToEvent");
function nextCursorForRows(rows, fallback) {
  const latest = rows.reduce((max, row) => Math.max(max, Math.trunc(Number(row.event_seq) || 0)), 0);
  if (latest > 0) return `seq:${latest}`;
  return fallback || null;
}
__name(nextCursorForRows, "nextCursorForRows");
async function handleListEvents(request, env, projectId) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const authError = await assertProjectRelayAuthorized(request, env, projectId);
  if (authError) return authError;
  const url = new URL(request.url);
  const limit = parseLimit(url);
  let after = url.searchParams.get("after")?.trim() || "";
  let rows;
  let cursorExpired = false;
  if (after) {
    const sequenceCursor = parseSequenceCursor(after);
    if (sequenceCursor != null) {
      ({ rows, after } = await readPageAfter(env.DB, "github_events", sequenceCursor, env.DB.prepare(`
          select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
                 summary, payload_json, received_at
            from github_events
           where project_id = ?
             and rowid > ${pageStartSql("github_events")}
           order by rowid desc
           limit ?
        `).bind(projectId, sequenceCursor, sequenceCursor, limit)));
    } else {
      const cursor = await env.DB.prepare("select rowid as event_seq, event_id from github_events where project_id = ? and event_id = ? limit 1").bind(projectId, after).first();
      if (cursor) {
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
                   summary, payload_json, received_at
              from github_events
             where project_id = ?
               and rowid > ?
             order by rowid desc
             limit ?
          `).bind(projectId, cursor.event_seq, limit).all()).results ?? [];
      } else {
        cursorExpired = true;
        rows = (await env.DB.prepare(`
            select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
                   summary, payload_json, received_at
              from github_events
             where project_id = ?
             order by rowid desc
             limit ?
          `).bind(projectId, limit).all()).results ?? [];
      }
    }
  } else {
    rows = (await env.DB.prepare(`
        select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
               summary, payload_json, received_at
          from github_events
         where project_id = ?
         order by rowid desc
         limit ?
      `).bind(projectId, limit).all()).results ?? [];
  }
  return json2({
    events: rows.map(rowToEvent),
    nextCursor: nextCursorForRows(rows, after),
    cursorExpired
  });
}
__name(handleListEvents, "handleListEvents");
function isFreshAccountRepoMapping(mapping, accountId, nowMs = Date.now()) {
  if (mapping?.account_id !== accountId) return false;
  const verifiedAtMs = typeof mapping.account_verified_at === "string" ? Date.parse(mapping.account_verified_at) : NaN;
  return Number.isFinite(verifiedAtMs) && nowMs - verifiedAtMs <= ACCOUNT_MAPPING_VERIFY_TTL_MS;
}
__name(isFreshAccountRepoMapping, "isFreshAccountRepoMapping");
async function authorizeRepoEventRead(request, env, repo, preloaded) {
  const accountId = preloaded && "accountId" in preloaded ? preloaded.accountId ?? null : await authenticateAccount(request, env);
  if (accountId) {
    const mapping = preloaded && "mapping" in preloaded ? preloaded.mapping ?? null : await readInstalledGitHubRepositoryAccount(env, repo);
    if (mapping?.account_id === accountId) {
      if (isFreshAccountRepoMapping(mapping, accountId)) {
        return { authorized: true, accountId };
      }
      const reauth = await assertGitHubRepoAuthorized(request, env, repo);
      if (!reauth.authorized) return { authorized: false, response: reauth.response };
      await env.DB.prepare("update github_app_repositories set account_verified_at = ? where repository_key = ? and account_id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), `${repo.owner}/${repo.name}`.toLowerCase(), accountId).run().catch(() => {
      });
      return { authorized: true, accountId };
    }
    if (!mapping) {
      return {
        authorized: false,
        response: json2({ ok: false, error: "unauthorized" }, { status: 401 })
      };
    }
    const auth2 = await assertGitHubRepoAuthorized(request, env, repo);
    if (!auth2.authorized) return { authorized: false, response: auth2.response };
    const repositoryKey = `${repo.owner}/${repo.name}`.toLowerCase();
    if (await associateGitHubRepositoryWithAccount(env, repositoryKey, repositoryKey, accountId)) {
      return { authorized: true, accountId };
    }
    return {
      authorized: false,
      response: json2({ ok: false, error: "unauthorized" }, { status: 401 })
    };
  }
  const auth = await assertGitHubRepoAuthorized(request, env, repo);
  if (auth.authorized) return { authorized: true, accountId: null };
  return { authorized: false, response: auth.response };
}
__name(authorizeRepoEventRead, "authorizeRepoEventRead");
async function handleListRepoEvents(request, env, repo) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const url = new URL(request.url);
  const limit = parseLimit(url);
  const ascending = url.searchParams.get("order")?.trim().toLowerCase() === "asc";
  const order = ascending ? "asc" : "desc";
  const queryLimit = ascending ? limit + 1 : limit;
  let after = url.searchParams.get("after")?.trim() || "";
  const repoFullName = `${repo.owner}/${repo.name}`.toLowerCase();
  const parsedSeqCursor = after ? parseSequenceCursor(after) : null;
  const preAuthAccountId = await authenticateAccount(request, env);
  if (preAuthAccountId && (!after || parsedSeqCursor != null)) {
    const afterSeq = parsedSeqCursor;
    const cursorPredicate = afterSeq === null ? "" : ` and rowid > ${pageStartSql("github_events")}`;
    const pageStmt = env.DB.prepare(`
        select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
               summary, payload_json, received_at
          from github_events
         where repository_full_name = ? collate nocase and account_id = ?${cursorPredicate}
         order by rowid ${order}
         limit ?
      `).bind(
      repoFullName,
      preAuthAccountId,
      ...afterSeq === null ? [] : [afterSeq, afterSeq],
      queryLimit
    );
    const batchStmts = [installedGitHubRepositoryAccountStatement(env, repo), pageStmt];
    if (ascending) {
      batchStmts.push(gitHubHistoryBoundsStatement(env, afterSeq));
    } else if (afterSeq !== null) {
      batchStmts.push(env.DB.prepare(`select ${pageStartSql("github_events")} as seq`).bind(afterSeq, afterSeq));
    }
    const batch = await env.DB.batch(batchStmts);
    const mapping = batch[0]?.results?.[0] ?? null;
    if (isFreshAccountRepoMapping(mapping, preAuthAccountId)) {
      let rows = batch[1]?.results ?? [];
      let retention;
      if (ascending) {
        const parsed = parseGitHubHistoryBounds(env, batch[2]);
        after = parsed.after ?? after;
        retention = parsed.retention;
      } else if (afterSeq !== null) {
        const startRow = batch[2]?.results?.[0];
        if (startRow?.seq != null) after = `seq:${startRow.seq}`;
      }
      const hasMore = ascending && rows.length > limit;
      if (hasMore) rows = rows.slice(0, limit);
      return json2({
        events: rows.map(rowToEvent),
        nextCursor: nextCursorForRows(rows, after),
        cursorExpired: false,
        ...ascending ? { hasMore, ...retention } : {}
      });
    }
    const authorization2 = await authorizeRepoEventRead(request, env, repo, { accountId: preAuthAccountId, mapping });
    if (!authorization2.authorized) return authorization2.response;
    return await readAuthorizedRepoEventsResponse(env, repoFullName, authorization2.accountId, { limit, ascending, order, queryLimit, after });
  }
  const authorization = await authorizeRepoEventRead(request, env, repo, { accountId: preAuthAccountId });
  if (!authorization.authorized) return authorization.response;
  return await readAuthorizedRepoEventsResponse(env, repoFullName, authorization.accountId, { limit, ascending, order, queryLimit, after });
}
__name(handleListRepoEvents, "handleListRepoEvents");
async function readAuthorizedRepoEventsResponse(env, repoFullName, accountId, params) {
  const { limit, ascending, order, queryLimit } = params;
  let { after } = params;
  const accountPredicate = accountId ? " and account_id = ?" : "";
  const accountBinding = accountId ? [accountId] : [];
  let afterSequence = null;
  let cursorExpired = false;
  if (after) {
    const sequenceCursor = parseSequenceCursor(after);
    if (sequenceCursor != null) {
      afterSequence = sequenceCursor;
    } else {
      const cursor = await env.DB.prepare(`select rowid as event_seq, event_id from github_events where repository_full_name = ? collate nocase${accountPredicate} and event_id = ? limit 1`).bind(repoFullName, ...accountBinding, after).first();
      if (cursor) {
        afterSequence = cursor.event_seq;
      } else {
        cursorExpired = true;
      }
    }
  }
  const cursorPredicate = afterSequence === null ? "" : ` and rowid > ${pageStartSql("github_events")}`;
  const page = env.DB.prepare(`
      select rowid as event_seq, event_id, github_event, github_delivery, repository_full_name,
             summary, payload_json, received_at
        from github_events
       where repository_full_name = ? collate nocase${accountPredicate}${cursorPredicate}
       order by rowid ${order}
       limit ?
    `).bind(
    repoFullName,
    ...accountBinding,
    ...afterSequence === null ? [] : [afterSequence, afterSequence],
    queryLimit
  );
  let rows;
  let retention;
  if (ascending) {
    const result = await readGitHubPageWithHistory(env, page, afterSequence);
    rows = result.rows;
    after = result.after ?? after;
    retention = result.retention;
  } else if (afterSequence === null) rows = (await page.all()).results ?? [];
  else ({ rows, after } = await readPageAfter(env.DB, "github_events", afterSequence, page));
  const hasMore = ascending && rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);
  return json2({
    events: rows.map(rowToEvent),
    nextCursor: nextCursorForRows(rows, after),
    cursorExpired,
    ...ascending ? { hasMore, ...retention } : {}
  });
}
__name(readAuthorizedRepoEventsResponse, "readAuthorizedRepoEventsResponse");
async function handleRepoSubscription(request, env, repo) {
  const upgradeRequired = requireWebSocketUpgrade(request);
  if (upgradeRequired) return upgradeRequired;
  const authorization = await authorizeRepoEventRead(request, env, repo);
  if (!authorization.authorized) return authorization.response;
  const repoFullName = `${repo.owner}/${repo.name}`;
  const stub = repoEventsObject(env, repoFullName);
  return await stub.fetch(
    new Request(`https://repo-events.internal/subscribe?repo=${encodeURIComponent(repoFullName)}`, {
      headers: { upgrade: "websocket" }
    })
  );
}
__name(handleRepoSubscription, "handleRepoSubscription");
function githubApiBaseUrl(env) {
  return (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
}
__name(githubApiBaseUrl, "githubApiBaseUrl");
async function createAppJwtOrErrorResponse(env) {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKey) {
    if (appId || privateKey) deliveryFailed("github", "configure", "invalid_config", "none");
    return { response: json2({ ok: false, error: "GitHub App credentials are not configured on the relay." }, { status: 503 }) };
  }
  try {
    return { jwt: await createGitHubAppJwt(appId, privateKey) };
  } catch (error2) {
    captureException(error2);
    return {
      response: json2(
        { ok: false, error: `GitHub App JWT could not be created: ${error2 instanceof Error ? error2.message : String(error2)}` },
        { status: 502 }
      )
    };
  }
}
__name(createAppJwtOrErrorResponse, "createAppJwtOrErrorResponse");
async function handleWebhookHeal(request, env, repo) {
  if (request.method !== "POST") return text2("method not allowed", 405);
  const webhookSecret = String(env.GITHUB_WEBHOOK_SECRET ?? "").trim();
  if (!webhookSecret) {
    deliveryFailed("github", "configure", "unconfigured", "none");
    return json2({ ok: false, error: "GitHub webhook secret is not configured" }, { status: 503 });
  }
  const auth = await assertGitHubRepoAuthorized(request, env, repo, "admin");
  if (!auth.authorized) return auth.response;
  const appAuth = await createAppJwtOrErrorResponse(env);
  if ("response" in appAuth) return appAuth.response;
  const appStatus = await fetchGitHubAppApiStatus(env, repo);
  if (!appStatus.configured || !appStatus.installed) {
    const error2 = appStatus.configured && !appStatus.installed && appStatus.error ? appStatus.error : "The DAEX GitHub App is not installed on this repository.";
    return json2({ ok: false, error: error2 }, { status: 409 });
  }
  const nowMs = Date.now();
  const elapsedMs = nowMs - lastWebhookHealAtMs;
  if (lastWebhookHealAtMs > 0 && elapsedMs < WEBHOOK_HEAL_COOLDOWN_MS) {
    const retryAfterSec = Math.max(1, Math.ceil((WEBHOOK_HEAL_COOLDOWN_MS - elapsedMs) / 1e3));
    return json2(
      { ok: false, error: "webhook heal was run recently; try again later" },
      { status: 429, headers: { "retry-after": String(retryAfterSec) } }
    );
  }
  lastWebhookHealAtMs = nowMs;
  const response = await fetch(`${githubApiBaseUrl(env)}/app/hook/config`, {
    method: "PATCH",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appAuth.jwt}`,
      "content-type": "application/json",
      "user-agent": "DAEX GitHub Webhook Relay",
      "x-github-api-version": GITHUB_REST_API_VERSION
    },
    body: JSON.stringify({ secret: webhookSecret })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message2 = isRecord(payload) && readString(payload, "message") || `GitHub App webhook config update failed with HTTP ${response.status}.`;
    return json2({ ok: false, error: message2 }, { status: 502 });
  }
  return json2({
    ok: true,
    healed: true,
    webhookUrl: isRecord(payload) ? readString(payload, "url") || null : null,
    contentType: isRecord(payload) ? readString(payload, "content_type") || null : null,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString()
  });
}
__name(handleWebhookHeal, "handleWebhookHeal");
async function handleWebhookDeliveries(request, env, repo) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  const auth = await assertGitHubRepoAuthorized(request, env, repo);
  if (!auth.authorized) return auth.response;
  const appAuth = await createAppJwtOrErrorResponse(env);
  if ("response" in appAuth) return appAuth.response;
  const limit = Math.min(100, parseLimit(new URL(request.url)));
  const response = await fetch(`${githubApiBaseUrl(env)}/app/hook/deliveries?per_page=100`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appAuth.jwt}`,
      "user-agent": "DAEX GitHub Webhook Relay",
      "x-github-api-version": GITHUB_REST_API_VERSION
    }
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(payload)) {
    const message2 = isRecord(payload) && readString(payload, "message") || `GitHub App delivery log fetch failed with HTTP ${response.status}.`;
    return json2({ ok: false, error: message2 }, { status: 502 });
  }
  const deliveries = payload.filter(isRecord).filter((item) => {
    if (item.repository_id == null) {
      const event = readString(item, "event").toLowerCase();
      return event === "ping" || event === "meta";
    }
    const repositoryId = Number(item.repository_id);
    if (!Number.isFinite(repositoryId)) return false;
    return auth.repositoryId != null && Math.trunc(repositoryId) === auth.repositoryId;
  }).map((item) => ({
    id: Number.isFinite(Number(item.id)) ? Math.trunc(Number(item.id)) : null,
    guid: readString(item, "guid") || null,
    event: readString(item, "event") || null,
    action: readString(item, "action") || null,
    status: readString(item, "status") || null,
    statusCode: Number.isFinite(Number(item.status_code)) ? Math.trunc(Number(item.status_code)) : null,
    deliveredAt: readString(item, "delivered_at") || null,
    redelivery: item.redelivery === true,
    installationId: item.repository_id != null && Number.isFinite(Number(item.installation_id)) ? Math.trunc(Number(item.installation_id)) : null
  })).slice(0, limit);
  return json2({ ok: true, deliveries, checkedAt: (/* @__PURE__ */ new Date()).toISOString() });
}
__name(handleWebhookDeliveries, "handleWebhookDeliveries");
async function handleRepoStatus(request, env, repo) {
  if (request.method !== "GET") return text2("method not allowed", 405);
  let accountId = null;
  let verifiedLiveGitHubAuth = false;
  if (repo.projectId) {
    const authError = await assertProjectRelayAuthorized(request, env, repo.projectId);
    if (authError) return authError;
    accountId = await authenticateAccount(request, env);
  } else {
    const auth = await assertGitHubRepoAuthorized(request, env, repo);
    verifiedLiveGitHubAuth = auth.authorized;
    accountId = await authenticateAccount(request, env);
    if (!auth.authorized && (!accountId || !await githubRepositoryAccountMatches(env, repo, accountId))) {
      return auth.response;
    }
  }
  const forceRefresh = new URL(request.url).searchParams.get("refresh") === "1";
  const key = `${repo.owner}/${repo.name}`.toLowerCase();
  const diagnostics = await readWebhookEventDiagnostics(env);
  let row = await env.DB.prepare(`
      select repository_full_name, installation_id, repository_selection,
             installed, last_seen_at, removed_at, account_id
        from github_app_repositories
       where repository_key = ?
       limit 1
    `).bind(key).first();
  if (accountId && row && row.account_id == null && await associateGitHubRepositoryWithAccount(env, key, row.repository_full_name, accountId)) {
    row = { ...row, account_id: accountId };
  } else if (verifiedLiveGitHubAuth && accountId && row?.account_id === accountId) {
    await env.DB.prepare("update github_app_repositories set account_verified_at = ? where repository_key = ? and account_id = ?").bind((/* @__PURE__ */ new Date()).toISOString(), key, accountId).run().catch(() => {
    });
  }
  const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
  const installedFromWebhook = row?.installed === 1 && !row.removed_at;
  if ((forceRefresh || !installedFromWebhook) && gitHubAppApiConfigured(env)) {
    const apiStatus = await fetchGitHubAppApiStatus(env, repo);
    if (apiStatus.configured && apiStatus.installed) {
      const fullName = `${repo.owner}/${repo.name}`;
      await upsertAppRepository(env, {
        owner: repo.owner,
        name: repo.name,
        fullName,
        key
      }, {
        installationId: apiStatus.installationId,
        repositorySelection: apiStatus.repositorySelection,
        sourceEvent: "github_app_api",
        seenAt: checkedAt
      });
      if (accountId) {
        await associateGitHubRepositoryWithAccount(env, key, fullName, accountId);
      }
      return json2({
        repo: { owner: repo.owner, name: repo.name, fullName },
        installed: true,
        state: "configured",
        installationId: apiStatus.installationId,
        repositorySelection: apiStatus.repositorySelection,
        lastSeenAt: checkedAt,
        webhookEvents: diagnostics.webhookEvents,
        missingWebhookEvents: diagnostics.missingWebhookEvents,
        webhookState: diagnostics.webhookState,
        webhookLastSeenAt: diagnostics.webhookLastSeenAt,
        checkedAt,
        error: null
      });
    }
    if (apiStatus.configured && apiStatus.error) {
      return json2({
        repo: { owner: repo.owner, name: repo.name, fullName: row?.repository_full_name ?? `${repo.owner}/${repo.name}` },
        installed: false,
        state: "error",
        installationId: row?.installation_id ?? null,
        repositorySelection: row?.repository_selection === "all" || row?.repository_selection === "selected" ? row.repository_selection : row?.repository_selection === "unknown" ? "unknown" : null,
        lastSeenAt: row?.last_seen_at ?? null,
        webhookEvents: diagnostics.webhookEvents,
        missingWebhookEvents: diagnostics.missingWebhookEvents,
        webhookState: diagnostics.webhookState,
        webhookLastSeenAt: diagnostics.webhookLastSeenAt,
        checkedAt,
        error: apiStatus.error
      }, { status: 502 });
    }
    if (forceRefresh && row) {
      await markAppRepositoryRemoved(env, {
        owner: repo.owner,
        name: repo.name,
        fullName: row.repository_full_name,
        key
      }, {
        installationId: row.installation_id,
        repositorySelection: row.repository_selection ?? "unknown",
        sourceEvent: "github_app_api",
        seenAt: checkedAt
      });
      return json2({
        repo: { owner: repo.owner, name: repo.name, fullName: row.repository_full_name },
        installed: false,
        state: "not_installed",
        installationId: row.installation_id,
        repositorySelection: row.repository_selection === "all" || row.repository_selection === "selected" ? row.repository_selection : row.repository_selection === "unknown" ? "unknown" : null,
        lastSeenAt: checkedAt,
        webhookEvents: diagnostics.webhookEvents,
        missingWebhookEvents: diagnostics.missingWebhookEvents,
        webhookState: diagnostics.webhookState,
        webhookLastSeenAt: diagnostics.webhookLastSeenAt,
        checkedAt,
        error: null
      });
    }
  }
  if (!row) {
    return json2({
      repo: { owner: repo.owner, name: repo.name, fullName: `${repo.owner}/${repo.name}` },
      installed: false,
      state: "not_installed",
      installationId: null,
      repositorySelection: null,
      lastSeenAt: null,
      webhookEvents: diagnostics.webhookEvents,
      missingWebhookEvents: diagnostics.missingWebhookEvents,
      webhookState: diagnostics.webhookState,
      webhookLastSeenAt: diagnostics.webhookLastSeenAt,
      checkedAt,
      error: null
    });
  }
  const installed = installedFromWebhook;
  return json2({
    repo: { owner: repo.owner, name: repo.name, fullName: row.repository_full_name },
    installed,
    state: installed ? "configured" : "not_installed",
    installationId: row.installation_id,
    repositorySelection: row.repository_selection === "all" || row.repository_selection === "selected" ? row.repository_selection : "unknown",
    lastSeenAt: row.last_seen_at,
    webhookEvents: diagnostics.webhookEvents,
    missingWebhookEvents: diagnostics.missingWebhookEvents,
    webhookState: diagnostics.webhookState,
    webhookLastSeenAt: diagnostics.webhookLastSeenAt,
    checkedAt,
    error: null
  });
}
__name(handleRepoStatus, "handleRepoStatus");
async function handleAccountIntegrations(request, env) {
  if (request.method !== "GET" && request.method !== "DELETE") return text2("method not allowed", 405);
  const accountId = await authenticateAccount(request, env);
  if (!accountId) return json2({ ok: false, error: "unauthorized" }, { status: 401 });
  if (request.method === "DELETE") {
    await env.DB.prepare("update github_app_repositories set unlinked_account_id = account_id, account_id = null where account_id = ?").bind(accountId).run();
    await env.DB.prepare("update github_events set account_id = null where account_id = ?").bind(accountId).run();
    await env.DB.prepare("update linear_organizations set unlinked_account_id = account_id, account_id = null where account_id = ?").bind(accountId).run();
    await env.DB.prepare("update linear_events set account_id = null where account_id = ?").bind(accountId).run();
    await env.DB.prepare("update cursor_webhook_secrets set unlinked_account_id = account_id, account_id = null where account_id = ?").bind(accountId).run();
    await env.DB.prepare("update cursor_events set account_id = null where account_id = ?").bind(accountId).run();
    await removeCustomHooksForAccount(env, accountId);
    return json2({ ok: true });
  }
  const repositories = (await env.DB.prepare(`
    select repository_full_name, owner, name, installation_id,
           repository_selection, installed
      from github_app_repositories
     where account_id = ?
     order by repository_full_name collate nocase
  `).bind(accountId).all()).results ?? [];
  const linearOrganizations = (await env.DB.prepare(`
    select org_id
      from linear_organizations
     where account_id = ?
     order by org_id
  `).bind(accountId).all()).results ?? [];
  return json2({
    repositories: repositories.map((row) => ({
      owner: row.owner,
      name: row.name,
      fullName: row.repository_full_name,
      installationId: row.installation_id,
      repositorySelection: row.repository_selection,
      installed: row.installed === 1
    })),
    linearOrganizations: linearOrganizations.map((row) => ({ organizationId: row.org_id }))
  });
}
__name(handleAccountIntegrations, "handleAccountIntegrations");
function hasMalformedEscape(pathname) {
  try {
    for (const segment of pathname.split("/")) decodeURIComponent(segment);
    return false;
  } catch {
    return true;
  }
}
__name(hasMalformedEscape, "hasMalformedEscape");
async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    return json2({ ok: true });
  }
  if (hasMalformedEscape(url.pathname)) return json2({ ok: false, error: "not found" }, { status: 404 });
  if (url.pathname === "/account/integrations") return await handleAccountIntegrations(request, env);
  if (url.pathname === "/hooks/register") return await handleCustomHookRegister(request, env);
  if (url.pathname === "/hooks/forward") return await handleCustomHookForward(request, env, ctx);
  if (url.pathname === "/hooks/events") return await handleListCustomHookEvents(request, env);
  if (url.pathname === "/hooks/ack") return await handleAckCustomHookEvents(request, env);
  if (url.pathname === "/hooks/subscribe") return await handleCustomHookSubscription(request, env);
  if (url.pathname === "/hooks/email-domain") return handleInboundEmailDomain(request, env);
  const customHook = routeCustomHookDelivery(url.pathname);
  if (customHook) return await handleCustomHookDelivery(request, env, customHook, ctx);
  if (url.pathname === "/cursor/register") return await handleCursorRegister(request, env);
  if (url.pathname === "/cursor/webhook") return await handleCursorWebhook(request, env, ctx);
  if (url.pathname === "/cursor/events") return await handleListCursorEvents(request, env);
  if (url.pathname === "/linear/orgs/register") return await handleLinearOrganizationRegister(request, env);
  if (url.pathname === "/linear/webhook") return await handleLinearWebhook(request, env, ctx);
  if (url.pathname === "/linear/oauth/callback") return handleLinearOAuthCallback(request);
  const linearOrganizationEvents = routeLinearOrganizationEvents(url.pathname);
  if (linearOrganizationEvents) {
    return await handleListLinearEvents(request, env, linearOrganizationEvents.organizationId);
  }
  const linearOrganizationSubscription = routeLinearOrganizationSubscription(url.pathname);
  if (linearOrganizationSubscription) {
    return await handleLinearOrganizationSubscription(request, env, linearOrganizationSubscription.organizationId);
  }
  if (url.pathname.startsWith("/linear/agent/")) return await handleLinearAgentRequest(request, env, url.pathname);
  const repoWebhookAdmin = routeRepoWebhookAdmin(url.pathname);
  if (repoWebhookAdmin?.action === "heal") return await handleWebhookHeal(request, env, repoWebhookAdmin);
  if (repoWebhookAdmin?.action === "deliveries") return await handleWebhookDeliveries(request, env, repoWebhookAdmin);
  const repoSubscription = routeRepoSubscription(url.pathname);
  if (repoSubscription) return await handleRepoSubscription(request, env, repoSubscription);
  const repoEvents = routeRepoEvents(url.pathname);
  if (repoEvents) return await handleListRepoEvents(request, env, repoEvents);
  const repoStatus = routeRepoStatus(url.pathname);
  if (repoStatus) return await handleRepoStatus(request, env, repoStatus);
  const route = routeProject(url.pathname);
  if (!route?.projectId) return text2("not found", 404);
  if (route.action === "webhook") return await handleGitHubWebhook(request, env, route.projectId, ctx);
  return await handleListEvents(request, env, route.projectId);
}
__name(handleRequest, "handleRequest");

// src/accountPurge.ts
var DIRECTORY_SECRET_HEADER = "x-ade-event-wake-secret";
var DELETED_ACCOUNTS_URL = "https://account-directory.internal/cloud/internal/deleted-accounts";
var DIRECTORY_TIMEOUT_MS = 1e4;
var DIRECTORIES2 = ["ACCOUNT_DIRECTORY_PRODUCTION", "ACCOUNT_DIRECTORY"];
var ACCOUNT_ID_MAX = 256;
var PURGE_AT_MS = [0, 15 * 6e4, 75 * 6e4, 3 * 36e5, 23 * 36e5];
var PURGES_PER_RUN = 40;
var PURGE_RECORD_KEEP_MS = 25 * 36e5;
var PURGE_RECORDS_MAX = 5e3;
function latestPurgePoint(deletedAt, now) {
  let point = null;
  for (const at of PURGE_AT_MS) if (now >= deletedAt + at) point = deletedAt + at;
  return point;
}
__name(latestPurgePoint, "latestPurgePoint");
function deleteEvents(db, accountId, now, table2, textColumns, account) {
  return [
    db.prepare(`
      insert into ${table2} (event_id, received_at, ${textColumns.join(", ")})
      select 'purged:' || rowid, ?2, ${textColumns.map(() => "''").join(", ")}
        from ${table2}
       where rowid = (select max(rowid) from ${table2}) and (${account})
    `).bind(accountId, new Date(now).toISOString()),
    db.prepare(`delete from ${table2} where ${account}`).bind(accountId)
  ];
}
__name(deleteEvents, "deleteEvents");
function accountPurgeStatements(db, accountId, now) {
  const one = /* @__PURE__ */ __name((sql) => db.prepare(sql).bind(accountId), "one");
  const two = /* @__PURE__ */ __name((sql) => db.prepare(sql).bind(accountId, accountId), "two");
  return [
    one("delete from custom_hook_events where account_id = ?"),
    one("delete from custom_hooks where account_id = ?"),
    ...deleteEvents(db, accountId, now, "github_events", ["project_id", "github_event", "summary", "payload_json"], "account_id = ?1"),
    one("update github_app_repositories set account_id = null where account_id = ?"),
    one("update github_app_repositories set unlinked_account_id = null where unlinked_account_id = ?"),
    ...deleteEvents(db, accountId, now, "linear_events", ["org_id", "event_type", "action", "body"], "account_id = ?1 or routed_account_id = ?1"),
    one("update linear_organizations set account_id = null where account_id = ?"),
    one("update linear_organizations set unlinked_account_id = null where unlinked_account_id = ?"),
    one("delete from linear_agent_members where account_id = ?"),
    one("update linear_agent_sessions set routed_account_id = null where routed_account_id = ?"),
    one("update linear_agent_installs set installed_by_account_id = null where installed_by_account_id = ?"),
    one("update linear_agent_installs set runner_account_id = null where runner_account_id = ?"),
    ...deleteEvents(db, accountId, now, "cursor_events", ["secret_id", "event_type", "status", "agent_id", "body"], "account_id = ?1"),
    two("delete from cursor_webhook_secrets where account_id = ? or unlinked_account_id = ?"),
    db.prepare(`
      insert into deleted_account_purges (account_id, purged_at) values (?, ?)
      on conflict (account_id) do update set purged_at = excluded.purged_at
    `).bind(accountId, now)
  ];
}
__name(accountPurgeStatements, "accountPurgeStatements");
var PurgeListFailure = class extends Error {
  constructor(reason) {
    super("deleted_accounts_list_failed");
    this.reason = reason;
  }
  reason;
  static {
    __name(this, "PurgeListFailure");
  }
};
async function deletedAccountsOf(binding, secret) {
  const response = await binding.fetch(DELETED_ACCOUNTS_URL, {
    method: "GET",
    headers: { [DIRECTORY_SECRET_HEADER]: secret },
    signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {
    });
    if (response.status === 503) return new PurgeListFailure(response.headers.has("retry-after") ? "unavailable" : "unconfigured");
    if (response.status === 500) return new PurgeListFailure("upstream");
    if (response.status >= 500) return new PurgeListFailure("unavailable");
    return new PurgeListFailure("access_refused");
  }
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.accounts)) return new PurgeListFailure("invalid_response");
  return body.accounts.flatMap((account) => {
    const userId = typeof account?.userId === "string" ? account.userId.trim() : "";
    const deletedAt = typeof account?.deletedAt === "number" && Number.isFinite(account.deletedAt) ? account.deletedAt : null;
    return userId && userId.length <= ACCOUNT_ID_MAX && deletedAt !== null ? [{ userId, deletedAt }] : [];
  });
}
__name(deletedAccountsOf, "deletedAccountsOf");
async function purgeDeletedAccounts(env, now = Date.now()) {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!secret) {
    if (env.ACCOUNT_DIRECTORY_PRODUCTION) deliveryFailed("account_purge", "configure", "unconfigured", "next_tick");
    return 0;
  }
  await env.DB.prepare("delete from deleted_account_purges where purged_at < ?").bind(now - PURGE_RECORD_KEEP_MS).run();
  const purgedAt = new Map(((await env.DB.prepare("select account_id, purged_at from deleted_account_purges limit ?").bind(PURGE_RECORDS_MAX).all()).results ?? []).map((row) => [row.account_id, row.purged_at]));
  const due = /* @__PURE__ */ new Map();
  let failure = null;
  for (const name of DIRECTORIES2) {
    const binding = env[name];
    if (!binding) continue;
    let listed;
    let error2 = "refused";
    try {
      listed = await deletedAccountsOf(binding, secret);
    } catch (thrown) {
      listed = new PurgeListFailure("transport");
      error2 = thrown instanceof Error ? thrown.name : "unknown";
    }
    if (listed instanceof PurgeListFailure) {
      console.warn(JSON.stringify({ kind: "account_purge_list_failed", directory: name, error: error2 }));
      if (name === "ACCOUNT_DIRECTORY_PRODUCTION") failure ??= listed;
      continue;
    }
    for (const account of listed) {
      const point = latestPurgePoint(account.deletedAt, now);
      const last = purgedAt.get(account.userId) ?? 0;
      if (point !== null && last < point) due.set(account.userId, last);
    }
  }
  const accounts = [...due].sort((a, b2) => a[1] - b2[1]).slice(0, PURGES_PER_RUN).map(([accountId]) => accountId);
  for (const accountId of accounts) {
    try {
      await env.DB.batch(accountPurgeStatements(env.DB, accountId, now));
    } catch (error2) {
      failure ??= error2;
    }
  }
  if (accounts.length > 0) console.log(JSON.stringify({ kind: "account_purge_ran", accounts: accounts.length, waiting: due.size - accounts.length }));
  if (failure) throw failure;
  return accounts.length;
}
__name(purgeDeletedAccounts, "purgeDeletedAccounts");

// ../worker-common/src/sentryScrub.ts
function workerSentryEnabled(environment, release) {
  return Boolean(release?.trim()) && environment !== "development";
}
__name(workerSentryEnabled, "workerSentryEnabled");
var REDACTED = "[redacted]";
var MESSAGE_LIMIT = 200;
var SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:art_v[12]|daex_git_v\d+)_[A-Za-z0-9._~+/=-]+(?:\?expires=\d+)?/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
  /\bsntrys_[A-Za-z0-9_=-]{20,}/g,
  /\b(?:xai-|gsk_|sk_live_|sk_test_|rk_live_)[A-Za-z0-9_-]{16,}/g,
  /\b(?:npm|hf)_[A-Za-z0-9]{30,}\b/g,
  /\b(?:crsr|grok)_[A-Za-z0-9]{24,}/g,
  /\bya29\.[A-Za-z0-9._-]{20,}/g,
  /\bauth_tokens\/[A-Za-z0-9._-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:api[_-]?key|token|secret|password|authorization|cookie)\s*[:=]\s*\S+/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/gi
];
var URL_QUERY = /((?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s?"'<>]*)\?[^\s"'<>]*/gi;
var RELAY_KEY_PATH = /\/(host|connect|prewarm|machines)\/[^\s/?#"']+/g;
var RELAY_EXPO_PATH = /\/e\/+[^\s/?#"']+(?:\/+[^\s/?#"']*)?/g;
var RELAY_HOOK_PATH = /\/hooks\/(?!(?:register|events|ack|subscribe)(?:[/?#\s"']|$))[^\s/?#"']+\/[^\s/?#"']+/g;
var VOICE_AUTH_TOKEN_PATH = /\/auth_tokens\/[^\s/?#"']+/g;
var SENSITIVE_KEY = /token|secret|passw|authorization|cookie|api[_-]?key|credential|private[_-]?key|signature|payload|body|machine[_-]?key|pairing/i;
function scrubString(value) {
  let out = value.replace(URL_QUERY, "$1?[redacted]");
  out = out.replace(RELAY_KEY_PATH, "/$1/[key]").replace(RELAY_EXPO_PATH, "/e/[key]/[token]").replace(RELAY_HOOK_PATH, "/hooks/[id]/[token]").replace(VOICE_AUTH_TOKEN_PATH, "/auth_tokens/[token]");
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}
__name(scrubString, "scrubString");
function scrubValue(value, depth = 0) {
  if (typeof value === "string") return scrubString(value);
  if (!value || typeof value !== "object") return value;
  if (depth > 8) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) && typeof item !== "number" ? REDACTED : scrubValue(item, depth + 1);
  }
  return out;
}
__name(scrubValue, "scrubValue");
function scrubEvent(event) {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
  }
  delete event.user;
  const scrubbed = scrubValue(event);
  for (const exception of scrubbed.exception?.values ?? []) {
    if (exception.type === "SyntaxError") exception.value = REDACTED;
    else if (exception.value && exception.value.length > MESSAGE_LIMIT) exception.value = `${exception.value.slice(0, MESSAGE_LIMIT)}\u2026`;
  }
  if (scrubbed.message && scrubbed.message.length > MESSAGE_LIMIT) scrubbed.message = `${scrubbed.message.slice(0, MESSAGE_LIMIT)}\u2026`;
  return scrubbed;
}
__name(scrubEvent, "scrubEvent");
function titleMessageEvent(event) {
  for (const exception of event.exception?.values ?? []) {
    if (exception.type || !exception.mechanism?.synthetic || !exception.value) continue;
    exception.type = exception.value;
    exception.value = "";
    exception.mechanism.synthetic = false;
  }
  return event;
}
__name(titleMessageEvent, "titleMessageEvent");
function scrubBreadcrumb(breadcrumb) {
  if (breadcrumb.category === "console") return null;
  return scrubValue(breadcrumb);
}
__name(scrubBreadcrumb, "scrubBreadcrumb");
function scrubSpan(span) {
  if (span.name) span.name = scrubString(span.name);
  if (span.attributes) span.attributes = scrubValue(span.attributes);
  return span;
}
__name(scrubSpan, "scrubSpan");
var PER_FAILURE_PER_HOUR = 5;
var TOTAL_PER_HOUR = 60;
var HOUR_MS = 60 * 60 * 1e3;
var windowStart = 0;
var total = 0;
var perFailure = /* @__PURE__ */ new Map();
var CLOUDFLARE_DEPLOY_RESET = "durable-object-code-updated";
function admitEvent(event, nowMs = Date.now()) {
  const text3 = event.exception?.values?.map((value) => value.value ?? "").join("\n") || event.message || "";
  const transient = cloudflareTransientKindOfText(text3);
  if (transient === CLOUDFLARE_DEPLOY_RESET) return false;
  if (transient && !event.fingerprint?.length) event.fingerprint = ["cloudflare", transient];
  if (nowMs - windowStart >= HOUR_MS) {
    windowStart = nowMs;
    total = 0;
    perFailure.clear();
  }
  const exception = event.exception?.values?.[event.exception.values.length - 1];
  const key = event.fingerprint?.join("|") ?? `${exception?.type ?? "message"}|${event.transaction ?? ""}|${(exception?.value ?? event.message ?? "").slice(0, 80)}`;
  const seen = perFailure.get(key) ?? 0;
  if (total >= TOTAL_PER_HOUR || seen >= PER_FAILURE_PER_HOUR) return false;
  perFailure.set(key, seen + 1);
  total += 1;
  return true;
}
__name(admitEvent, "admitEvent");

// ../worker-common/src/posthogLogs.ts
var PUBLIC_TOKEN = /^phc_[A-Za-z0-9_-]{8,}$/;
var DEFAULT_HOST = "https://us.i.posthog.com";
var SEVERITY = { info: 9, warn: 13, error: 17 };
var SAMPLE_OK = 0.02;
var SAMPLE_CLIENT_ERROR = 0.1;
var MAX_RECORDS_PER_MINUTE = 120;
var SEND_TIMEOUT_MS = 2e3;
var ROUTE_WORDS = /* @__PURE__ */ new Set([
  ".well-known",
  "a",
  "account",
  "ack",
  "activities",
  "admin",
  "agent",
  "agents",
  "approve",
  "attention",
  "bindings",
  "callback",
  "claim",
  "clerk",
  "code",
  "coding-agents",
  "connect",
  "cursor",
  "daily",
  "deliveries",
  "developer-token",
  "device",
  "devices",
  "diagnostics",
  "events",
  "github",
  "graphql",
  "heal",
  "health",
  "hooks",
  "host",
  "install",
  "installation",
  "integrations",
  "jev",
  "leaderboards",
  "linear",
  "m",
  "machines",
  "maintain",
  "mcp",
  "mcp-account",
  "members",
  "models",
  "music",
  "notify",
  "oauth",
  "oauth-authorization-server",
  "oauth-protected-resource",
  "openid-configuration",
  "orgs",
  "pairing",
  "pipe",
  "preferences",
  "presence",
  "prewarm",
  "projects",
  "reconcile",
  "register",
  "registry",
  "repos",
  "router",
  "runner",
  "session",
  "sessions",
  "settings",
  "snapshot",
  "start",
  "state",
  "status",
  "subscribe",
  "systemone",
  "token",
  "update",
  "upload",
  "usage-research",
  "user",
  "vault",
  "webhook",
  "webhooks"
]);
var KEY_CARRIERS = /* @__PURE__ */ new Set(["host", "connect", "prewarm", "machines", "hooks", "webhooks"]);
var MAX_SEGMENTS = 5;
function routeTemplate(pathname) {
  const out = [];
  for (const segment of pathname.split("/").slice(1, 1 + MAX_SEGMENTS)) {
    if (!segment) continue;
    if (!ROUTE_WORDS.has(segment)) {
      out.push(":id");
      continue;
    }
    out.push(segment);
    if (KEY_CARRIERS.has(segment)) {
      out.push(":id");
      break;
    }
  }
  return `/${out.join("/")}`;
}
__name(routeTemplate, "routeTemplate");
var windowStart2 = 0;
var windowCount = 0;
function admit(status, now) {
  const rate = status >= 500 ? 1 : status >= 400 ? SAMPLE_CLIENT_ERROR : SAMPLE_OK;
  if (rate < 1 && Math.random() >= rate) return false;
  if (now - windowStart2 >= 6e4) {
    windowStart2 = now;
    windowCount = 0;
  }
  if (windowCount >= MAX_RECORDS_PER_MINUTE) return false;
  windowCount += 1;
  return true;
}
__name(admit, "admit");
function attributeList(attrs) {
  const list = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (value === void 0) continue;
    list.push({
      key,
      value: typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
    });
  }
  return list;
}
__name(attributeList, "attributeList");
function send(env, ctx, worker, level, event, attrs) {
  try {
    const token = env.POSTHOG_LOGS_TOKEN?.trim() || env.POSTHOG_PROJECT_TOKEN?.trim() || "";
    if (!PUBLIC_TOKEN.test(token)) return;
    const host = (env.POSTHOG_LOGS_HOST ?? env.POSTHOG_HOST ?? DEFAULT_HOST).trim().replace(/\/+$/, "");
    const body = JSON.stringify({
      resourceLogs: [{
        resource: {
          attributes: attributeList({
            "service.name": worker,
            "deployment.environment": env.SENTRY_ENVIRONMENT?.trim() || "development",
            ...env.SENTRY_RELEASE?.trim() ? { "service.version": env.SENTRY_RELEASE.trim().replace(/^ade@/, "") } : {}
          })
        },
        scopeLogs: [{
          scope: { name: "ade-worker-logs" },
          logRecords: [{
            timeUnixNano: `${Date.now()}000000`,
            severityNumber: SEVERITY[level],
            severityText: level.toUpperCase(),
            body: { stringValue: event },
            attributes: attributeList({ event, ...attrs })
          }]
        }]
      }]
    });
    const pending = fetch(`${host}/i/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
    }).then(() => void 0, () => void 0);
    ctx?.waitUntil(pending);
  } catch {
  }
}
__name(send, "send");
function errorClass(error2) {
  const name = error2 instanceof Error ? error2.name : typeof error2;
  return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : "Error";
}
__name(errorClass, "errorClass");
function reportRequest(env, ctx, worker, request, status, startedAt, error2) {
  try {
    const route = routeTemplate(new URL(request.url).pathname);
    if (route === "/health") return;
    const failed = error2 !== void 0;
    if (!admit(failed ? 500 : status, Date.now())) return;
    const level = failed || status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    send(env, ctx, worker, level, "request_completed", {
      method: request.method,
      route,
      status,
      duration_ms: Math.max(0, Date.now() - startedAt),
      error_class: failed ? errorClass(error2) : void 0
    });
  } catch {
  }
}
__name(reportRequest, "reportRequest");
function reportJobFailure(env, ctx, worker, job, error2) {
  if (!admit(500, Date.now())) return;
  send(env, ctx, worker, "error", "job_failed", { job: job.slice(0, 40), error_class: errorClass(error2) });
}
__name(reportJobFailure, "reportJobFailure");

// ../worker-common/src/sentry.ts
function workerSentryOptions(env, { worker, ...tracing }) {
  const environment = env.SENTRY_ENVIRONMENT?.trim() || "development";
  return {
    ...tracing,
    dsn: env.SENTRY_DSN,
    release: env.SENTRY_RELEASE,
    dist: `worker-${worker}`,
    environment,
    enabled: workerSentryEnabled(environment, env.SENTRY_RELEASE),
    initialScope: { tags: { worker } },
    ignoreErrors: ["AbortError", "The operation was aborted", "Network connection lost"],
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { allow: ["user-agent", "content-type", "content-length", "accept", "cf-ray"] },
        response: false
      },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false
    },
    // `urlQueryParams: false` already keeps the query out of `request.url`,
    // `url.full` and `url.query` (checked in @sentry/core 11.7). A query can hold
    // an OAuth code and state (the GitHub App callback), so a `query_string` that
    // any later SDK path fills is dropped here too; `scrubString` only strips a
    // query that follows a path.
    beforeSend: /* @__PURE__ */ __name((event) => {
      if (event.request) delete event.request.query_string;
      return admitEvent(event) ? titleMessageEvent(scrubEvent(event)) : null;
    }, "beforeSend"),
    beforeSendSpan: /* @__PURE__ */ __name((span) => scrubSpan(span), "beforeSendSpan"),
    beforeBreadcrumb: /* @__PURE__ */ __name((breadcrumb) => scrubBreadcrumb(breadcrumb), "beforeBreadcrumb")
  };
}
__name(workerSentryOptions, "workerSentryOptions");

// src/sentry.ts
var sentryOptions = /* @__PURE__ */ __name((env) => workerSentryOptions(env, {
  worker: "ade-github-webhook-relay",
  tracesSampleRate: 0.01,
  // This Worker calls no other Worker. No trace headers on GitHub or Linear calls.
  tracePropagationTargets: []
}), "sentryOptions");

// src/index.ts
var WORKER_NAME = "ade-github-webhook-relay";
var RepoEventsDurableObject2 = instrumentDurableObjectWithSentry(sentryOptions, RepoEventsDurableObject);
var index_default = withSentry(sentryOptions, {
  async fetch(request, env, ctx) {
    const startedAt = Date.now();
    try {
      const response = await handleRequest(request, { ...env, DB: retryD1Reads(env.DB) }, ctx);
      reportRequest(env, ctx, WORKER_NAME, request, response.status, startedAt);
      return response;
    } catch (error2) {
      const transient = cloudflareTransientKind(error2);
      if (transient) {
        logCloudflareTransient("ade-webhook-relay", transient, scrubString(new URL(request.url).pathname), error2);
        const response = transientUnavailableResponse();
        reportRequest(env, ctx, WORKER_NAME, request, response.status, startedAt, error2);
        return response;
      }
      captureException(error2);
      reportRequest(env, ctx, WORKER_NAME, request, 500, startedAt, error2);
      const message2 = error2 instanceof Error ? error2.message : String(error2);
      console.error("relay.unhandled_error", { route: routeTemplate(new URL(request.url).pathname), message: scrubString(message2) });
      return new Response(JSON.stringify({ ok: false, error: "internal_error" }), {
        status: 500,
        headers: { "content-type": "application/json" }
      });
    }
  },
  // Inbound-email doorbells (customHooks.ts, `handleCustomHookEmail`). Only
  // reached once Email Routing's catch-all sends a domain's mail here.
  async email(message2, env, ctx) {
    try {
      await handleCustomHookEmail(message2, { ...env, DB: retryD1Reads(env.DB) }, ctx);
    } catch (error2) {
      if (!(error2 instanceof InboundMailboxFullError)) reportJobFailure(env, ctx, WORKER_NAME, "inbound_email", error2);
      throw error2;
    }
  },
  // The cron jobs: start ADE's Beta workflow (src/betaTimer.ts), send
  // forwarded webhook deliveries the account directory didn't take yet
  // (customHooks.ts; one indexed read when none waits), purge the
  // accounts deleted in the last day (accountPurge.ts; one directory read
  // each when none was), and delete expired events (eventRetention.ts).
  // Each handled failure is reported here. Beta timer throws still reach the wrapper.
  async scheduled(_event, env, ctx) {
    const forwards = retryHookForwards({ ...env, DB: retryD1Reads(env.DB) }).catch((error2) => {
      reportJobFailure(env, ctx, WORKER_NAME, "hook_forwards", error2);
      const transient = Boolean(cloudflareTransientKind(error2));
      deliveryFailed("hook_forward", "cron", transient ? "unavailable" : "exception", "next_tick", transient);
    });
    const purges = purgeDeletedAccounts(env).catch((error2) => {
      reportJobFailure(env, ctx, WORKER_NAME, "account_purge", error2);
      if (error2 instanceof PurgeListFailure) {
        if (error2.reason !== "upstream") deliveryFailed("account_purge", "list", error2.reason, "next_tick", error2.reason === "transport" || error2.reason === "unavailable");
      } else {
        const transient = Boolean(cloudflareTransientKind(error2));
        deliveryFailed("account_purge", "cleanup", transient ? "unavailable" : "database", "next_tick", transient);
      }
    });
    const retention = pruneAllExpiredEvents(env).catch((error2) => {
      captureException(error2);
      reportJobFailure(env, ctx, WORKER_NAME, "event_retention", error2);
    });
    try {
      await runBetaTimer(env);
    } catch (error2) {
      reportJobFailure(env, ctx, WORKER_NAME, "beta_timer", error2);
      throw error2;
    } finally {
      await Promise.all([forwards, purges, retention]);
    }
  }
});
export {
  RepoEventsDurableObject2 as RepoEventsDurableObject,
  index_default as default
};
//# sourceMappingURL=index.js.map
