// ade_server.cpp - persistent speech worker mode for DAEX's bundled transcribe-cli.
//
// The materialize script (scripts/materialize-whisper-resources.mjs) compiles
// this file INTO transcribe-cli at the pinned transcribe.cpp commit and renames
// the upstream CLI entry point to transcribe_cli_main. The resulting binary
// behaves exactly like upstream transcribe-cli unless its first argument is
// `--ade-server`, so packaging, signing and release caches stay unchanged.
//
//   transcribe-cli --ade-server --probe
//       prints {"type":"probe",...} and exits 0 (used to detect support).
//   transcribe-cli --ade-server -m MODEL [--threads N] [-l en] [--max-samples N]
//       loads the model once, prints {"type":"ready",...}, then serves requests.
//
// Wire protocol (little-endian):
//   request  (stdin):  16-byte header { "ADS1", u32 id, u32 n_samples, u32 flags }
//                      followed by n_samples float32 16 kHz mono PCM samples.
//                      n_samples == 0 is a ping.
//   response (stdout): one JSON object per line, e.g.
//                      {"type":"result","id":7,"ok":true,"text":"...","run_ms":12.3}
//                      {"type":"result","id":7,"ok":false,"error":"..."}
//
// stdin EOF (the parent closed the pipe or died) is a clean shutdown. Any
// framing error exits non-zero; the parent restarts the worker. stdout is
// reserved for responses: fd 1 is pointed at stderr after startup, so stray
// library prints can never corrupt the protocol stream.

#include "transcribe.h"

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#ifdef _WIN32
#    include <fcntl.h>
#    include <io.h>
#    define ADE_DUP _dup
#    define ADE_DUP2 _dup2
#    define ADE_FDOPEN _fdopen
#else
#    include <unistd.h>
#    define ADE_DUP dup
#    define ADE_DUP2 dup2
#    define ADE_FDOPEN fdopen
#endif

#ifndef ADE_SERVER_SOURCE_SHA
#    define ADE_SERVER_SOURCE_SHA "dev"
#endif

int transcribe_cli_main(int argc, char ** argv);

namespace {

constexpr int      kProtocolVersion   = 1;
constexpr uint32_t kDefaultMaxSamples = 16000u * 60u * 15u;  // 15 minutes of 16 kHz audio
constexpr int      kExitUsage         = 2;
constexpr int      kExitLoad          = 3;
constexpr int      kExitProtocol      = 4;
constexpr int      kExitBackend       = 5;

FILE * g_out = nullptr;

std::string json_escape(const char * s) {
    std::string out;
    for (const char * p = s ? s : ""; *p; ++p) {
        const unsigned char c = static_cast<unsigned char>(*p);
        if (c == '"') {
            out += "\\\"";
        } else if (c == '\\') {
            out += "\\\\";
        } else if (c == '\n') {
            out += "\\n";
        } else if (c == '\r') {
            out += "\\r";
        } else if (c == '\t') {
            out += "\\t";
        } else if (c < 0x20) {
            char buf[8];
            std::snprintf(buf, sizeof(buf), "\\u%04x", c);
            out += buf;
        } else {
            out += static_cast<char>(c);
        }
    }
    return out;
}

void emit(const std::string & line) {
    std::fwrite(line.data(), 1, line.size(), g_out);
    std::fputc('\n', g_out);
    std::fflush(g_out);
}

void emit_error(uint32_t id, const char * message) {
    emit(std::string("{\"type\":\"result\",\"id\":") + std::to_string(id) + ",\"ok\":false,\"error\":\"" +
         json_escape(message) + "\"}");
}

void log_cb(transcribe_log_level level, const char * msg, void *) {
    if ((level != TRANSCRIBE_LOG_LEVEL_WARN && level != TRANSCRIBE_LOG_LEVEL_ERROR) || msg == nullptr) {
        return;
    }
    std::fprintf(stderr, "ade-server: %s", msg);
    const size_t n = std::strlen(msg);
    if (n == 0 || msg[n - 1] != '\n') {
        std::fputc('\n', stderr);
    }
}

// Reads exactly `size` bytes. Returns the count read (short only on EOF/error).
size_t read_exact(void * dst, size_t size) {
    size_t got = 0;
    auto * p   = static_cast<unsigned char *>(dst);
    while (got < size) {
        const size_t n = std::fread(p + got, 1, size - got, stdin);
        if (n == 0) {
            break;
        }
        got += n;
    }
    return got;
}

uint32_t read_u32_le(const unsigned char * p) {
    return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) | (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

double ms_since(std::chrono::steady_clock::time_point start) {
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
}

bool result_present(transcribe_status st) {
    return st == TRANSCRIBE_OK || st == TRANSCRIBE_ERR_OUTPUT_TRUNCATED || st == TRANSCRIBE_ERR_OUTPUT_REPETITION ||
           st == TRANSCRIBE_ERR_ABORTED;
}

int server_main(int argc, char ** argv) {
    std::string model_path;
    std::string language    = "en";
    int         n_threads   = 0;
    uint32_t    max_samples = kDefaultMaxSamples;
    bool        probe       = false;

    for (int i = 1; i < argc; ++i) {
        const std::string a     = argv[i];
        const bool        has_v = i + 1 < argc;
        if (a == "--probe") {
            probe = true;
        } else if ((a == "-m" || a == "--model") && has_v) {
            model_path = argv[++i];
        } else if ((a == "-l" || a == "--language") && has_v) {
            language = argv[++i];
        } else if ((a == "-t" || a == "--threads") && has_v) {
            n_threads = std::atoi(argv[++i]);
            if (n_threads < 0) {
                n_threads = 0;
            }
        } else if (a == "--max-samples" && has_v) {
            const long long v = std::atoll(argv[++i]);
            if (v > 0 && v <= 0x7fffffffLL) {
                max_samples = static_cast<uint32_t>(v);
            }
        } else {
            std::fprintf(stderr, "ade-server: unknown argument %s\n", a.c_str());
            return kExitUsage;
        }
    }

#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif

    // Keep a private handle on the real stdout for protocol lines, then send
    // fd 1 to stderr so nothing else can write into the protocol stream.
    std::fflush(stdout);
    const int out_fd = ADE_DUP(1);
    if (out_fd < 0 || ADE_DUP2(2, 1) < 0) {
        std::fprintf(stderr, "ade-server: cannot reserve stdout\n");
        return kExitUsage;
    }
    g_out = ADE_FDOPEN(out_fd, "wb");
    if (g_out == nullptr) {
        std::fprintf(stderr, "ade-server: cannot open protocol stream\n");
        return kExitUsage;
    }

    if (probe) {
        emit(std::string("{\"type\":\"probe\",\"protocol\":") + std::to_string(kProtocolVersion) + ",\"source\":\"" +
             json_escape(ADE_SERVER_SOURCE_SHA) + "\"}");
        return 0;
    }
    if (model_path.empty()) {
        std::fprintf(stderr, "ade-server: -m MODEL is required\n");
        return kExitUsage;
    }

    // Once, before any model exists (the library's threading contract).
    transcribe_log_set(log_cb, nullptr);

    const auto load_start = std::chrono::steady_clock::now();

    struct transcribe_model_load_params mp;
    transcribe_model_load_params_init(&mp);
    struct transcribe_model * model = nullptr;
    transcribe_status         st    = transcribe_model_load_file(model_path.c_str(), &mp, &model);
    if (st != TRANSCRIBE_OK) {
        std::fprintf(stderr, "ade-server: model load failed: %s\n", transcribe_status_string(st));
        return kExitLoad;
    }
    if ((transcribe_model_roles(model) & TRANSCRIBE_ROLE_ASR) == 0) {
        std::fprintf(stderr, "ade-server: model has no ASR role\n");
        transcribe_model_free(model);
        return kExitLoad;
    }

    struct transcribe_session_params cp;
    transcribe_session_params_init(&cp);
    cp.n_threads                    = n_threads;
    struct transcribe_session * ctx = nullptr;
    st                              = transcribe_session_init(model, &cp, &ctx);
    if (st != TRANSCRIBE_OK) {
        std::fprintf(stderr, "ade-server: session init failed: %s\n", transcribe_status_string(st));
        transcribe_model_free(model);
        return kExitLoad;
    }

    emit(std::string("{\"type\":\"ready\",\"protocol\":") + std::to_string(kProtocolVersion) + ",\"source\":\"" +
         json_escape(ADE_SERVER_SOURCE_SHA) + "\",\"load_ms\":" + std::to_string(ms_since(load_start)) +
         ",\"backend\":\"" + json_escape(transcribe_model_backend(model)) + "\"}");

    std::vector<float> pcm;
    int                exit_code = 0;
    for (;;) {
        unsigned char header[16];
        const size_t  got = read_exact(header, sizeof(header));
        if (got == 0) {
            break;  // clean EOF: parent closed stdin
        }
        if (got != sizeof(header) || std::memcmp(header, "ADS1", 4) != 0) {
            std::fprintf(stderr, "ade-server: bad request header\n");
            exit_code = kExitProtocol;
            break;
        }
        const uint32_t id        = read_u32_le(header + 4);
        const uint32_t n_samples = read_u32_le(header + 8);
        if (n_samples > max_samples) {
            emit_error(id, "audio too long");
            exit_code = kExitProtocol;
            break;
        }
        pcm.resize(n_samples);
        const size_t want = static_cast<size_t>(n_samples) * sizeof(float);
        if (want > 0 && read_exact(pcm.data(), want) != want) {
            std::fprintf(stderr, "ade-server: truncated request body\n");
            exit_code = kExitProtocol;
            break;
        }
        if (n_samples == 0) {
            emit(std::string("{\"type\":\"result\",\"id\":") + std::to_string(id) +
                 ",\"ok\":true,\"text\":\"\",\"run_ms\":0}");
            continue;
        }

        struct transcribe_run_params rp;
        transcribe_run_params_init(&rp);
        rp.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;
        if (!language.empty()) {
            rp.language = language.c_str();
        }

        const auto run_start = std::chrono::steady_clock::now();
        st                   = transcribe_run(ctx, pcm.data(), static_cast<int>(n_samples), &rp);
        if (result_present(st)) {
            const char * text = transcribe_full_text(ctx);
            emit(std::string("{\"type\":\"result\",\"id\":") + std::to_string(id) + ",\"ok\":true,\"text\":\"" +
                 json_escape(text) + "\",\"run_ms\":" + std::to_string(ms_since(run_start)) + ",\"status\":\"" +
                 json_escape(transcribe_status_string(st)) + "\"}");
        } else {
            emit_error(id, transcribe_status_string(st));
            if (st == TRANSCRIBE_ERR_BACKEND || st == TRANSCRIBE_ERR_OOM) {
                // The session may be unusable; let the parent start a fresh worker.
                exit_code = kExitBackend;
                break;
            }
        }
        // Do not hold on to a long clip's buffer between requests.
        if (pcm.capacity() > 16000u * 60u) {
            std::vector<float>().swap(pcm);
        }
    }

    transcribe_session_free(ctx);
    transcribe_model_free(model);
    std::fclose(g_out);
    return exit_code;
}

}  // namespace

int main(int argc, char ** argv) {
    if (argc >= 2 && std::strcmp(argv[1], "--ade-server") == 0) {
        return server_main(argc - 1, argv + 1);
    }
    return transcribe_cli_main(argc, argv);
}
