// Independent DXGI desktop evidence recorder. Build from an x64 MSVC prompt:
// cl /nologo /std:c++17 /EHsc /O2 /W4 startup-desktop-capture.cpp
//
// The GUI subsystem avoids creating a console window which could steal focus.
// Redirect/inherit stdout and stderr when launching it from a wrapper. The
// wrapper may instead watch ready.json and inspect summary.json afterwards.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <shellapi.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <climits>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <deque>
#include <iomanip>
#include <limits>
#include <mutex>
#include <new>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(linker, "/SUBSYSTEM:WINDOWS")

using Microsoft::WRL::ComPtr;

namespace {

static_assert(sizeof(BITMAPFILEHEADER) == 14, "BMP file header must be packed to 14 bytes");
static_assert(sizeof(BITMAPINFOHEADER) == 40, "BMP info header must be 40 bytes");

constexpr uint64_t kPixelBudget = 256ull * 1024 * 1024;
constexpr size_t kRecordBudget = 8192;
constexpr DWORD kWaitMs = 10;
constexpr int kInitialTimeoutMs = 10000;

int64_t qpc() {
    LARGE_INTEGER value{};
    return QueryPerformanceCounter(&value) ? value.QuadPart : 0;
}

std::string hex32(uint32_t value) {
    char buffer[16]{};
    std::snprintf(buffer, sizeof(buffer), "0x%08lX", static_cast<unsigned long>(value));
    return buffer;
}

std::string hexptr(uintptr_t value) {
    std::ostringstream out;
    out << "0x" << std::hex << value;
    return out.str();
}

void stream_message(DWORD which, const std::string& text) {
    HANDLE h = GetStdHandle(which);
    if (h && h != INVALID_HANDLE_VALUE) {
        DWORD written = 0;
        WriteFile(h, text.data(), static_cast<DWORD>(text.size()), &written, nullptr);
    }
}

std::wstring path_join(const std::wstring& dir, const std::wstring& name) {
    if (!dir.empty() && (dir.back() == L'\\' || dir.back() == L'/')) return dir + name;
    return dir + L"\\" + name;
}

bool write_all(HANDLE h, const void* data, size_t size, DWORD& error) {
    const auto* p = static_cast<const unsigned char*>(data);
    while (size) {
        DWORD piece = static_cast<DWORD>(std::min<size_t>(size, 64u * 1024 * 1024));
        DWORD written = 0;
        if (!WriteFile(h, p, piece, &written, nullptr) || written == 0) {
            error = GetLastError();
            if (!error) error = ERROR_WRITE_FAULT;
            return false;
        }
        p += written;
        size -= written;
    }
    return true;
}

// Publish complete JSON by rename, so a polling wrapper cannot read a partial file.
bool publish_json(const std::wstring& dir, const wchar_t* name,
                  const std::string& text, DWORD& error) {
    const std::wstring final_path = path_join(dir, name);
    const std::wstring temp_path = final_path + L".tmp";
    HANDLE h = CreateFileW(temp_path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                           CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) { error = GetLastError(); return false; }
    bool ok = write_all(h, text.data(), text.size(), error);
    if (ok && !FlushFileBuffers(h)) { error = GetLastError(); ok = false; }
    if (!CloseHandle(h) && ok) { error = GetLastError(); ok = false; }
    if (ok && !MoveFileExW(temp_path.c_str(), final_path.c_str(), MOVEFILE_WRITE_THROUGH)) {
        error = GetLastError();
        ok = false;
    }
    if (!ok) DeleteFileW(temp_path.c_str());
    return ok;
}

struct Options {
    std::wstring output;
    int duration_ms = 8000;
    bool roi_given = false;
    int x = 0, y = 0, width = 0, height = 0;
};

bool parse_int(const wchar_t*& p, int& value) {
    wchar_t* end = nullptr;
    errno = 0;
    long long n = std::wcstoll(p, &end, 10);
    if (end == p || errno == ERANGE || n < INT_MIN || n > INT_MAX) return false;
    value = static_cast<int>(n);
    p = end;
    return true;
}

bool parse_roi(const wchar_t* text, Options& o) {
    const wchar_t* p = text;
    int v[4]{};
    for (int i = 0; i < 4; ++i) {
        if (!parse_int(p, v[i])) return false;
        if (i < 3) { if (*p != L',') return false; ++p; }
    }
    if (*p || v[2] <= 0 || v[3] <= 0) return false;
    o.x = v[0]; o.y = v[1]; o.width = v[2]; o.height = v[3];
    o.roi_given = true;
    return true;
}

bool parse_options(int argc, wchar_t** argv, Options& o, bool& help) {
    help = false;
    bool have_output = false, have_duration = false;
    for (int i = 1; i < argc; ++i) {
        std::wstring arg = argv[i];
        if (arg == L"--help" || arg == L"-h") { help = true; return true; }
        if (arg == L"--output" && !have_output && i + 1 < argc) {
            o.output = argv[++i];
            have_output = !o.output.empty();
            if (!have_output) return false;
        } else if (arg == L"--duration-ms" && !have_duration && i + 1 < argc) {
            const wchar_t* p = argv[++i];
            if (!parse_int(p, o.duration_ms) || *p || o.duration_ms < 1 || o.duration_ms > 60000) return false;
            have_duration = true;
        } else if (arg == L"--roi" && !o.roi_given && i + 1 < argc) {
            if (!parse_roi(argv[++i], o)) return false;
        } else return false;
    }
    return have_output;
}

struct Desktop {
    RECT screen{};
    DWORD display_frequency_hz = 0; // 0 means unavailable or unspecified
    DXGI_OUTDUPL_DESC duplication_desc{};
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<IDXGIOutputDuplication> duplication;
    ComPtr<ID3D11Texture2D> staging;
};

// Choose the output by its primary HMONITOR, not adapter/output enumeration order.
bool initialize_desktop(Desktop& d, Options& o, std::string& stage, uint32_t& code) {
    if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
        stage = "SetProcessDpiAwarenessContext"; code = GetLastError(); return false;
    }
    POINT origin{};
    HMONITOR primary = MonitorFromPoint(origin, MONITOR_DEFAULTTOPRIMARY);
    if (!primary) { stage = "MonitorFromPoint"; code = GetLastError(); return false; }

    ComPtr<IDXGIFactory1> factory;
    HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf()));
    if (FAILED(hr)) { stage = "CreateDXGIFactory1"; code = static_cast<uint32_t>(hr); return false; }
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput> output;
    DXGI_OUTPUT_DESC desc{};
    bool found = false;
    for (UINT a = 0; !found; ++a) {
        ComPtr<IDXGIAdapter1> candidate;
        hr = factory->EnumAdapters1(a, candidate.GetAddressOf());
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        if (FAILED(hr)) { stage = "EnumAdapters1"; code = static_cast<uint32_t>(hr); return false; }
        for (UINT j = 0;; ++j) {
            ComPtr<IDXGIOutput> candidate_output;
            hr = candidate->EnumOutputs(j, candidate_output.GetAddressOf());
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            if (FAILED(hr)) { stage = "EnumOutputs"; code = static_cast<uint32_t>(hr); return false; }
            DXGI_OUTPUT_DESC candidate_desc{};
            hr = candidate_output->GetDesc(&candidate_desc);
            if (FAILED(hr)) { stage = "GetOutputDesc"; code = static_cast<uint32_t>(hr); return false; }
            if (candidate_desc.AttachedToDesktop && candidate_desc.Monitor == primary) {
                adapter = candidate; output = candidate_output; desc = candidate_desc; found = true; break;
            }
        }
    }
    if (!found) { stage = "primary_output_not_found"; code = 0; return false; }
    // Desktop Duplication returns unrotated surfaces. Reject rotated displays
    // rather than silently recording the wrong coordinates.
    if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED) {
        stage = "rotated_primary_not_supported"; code = static_cast<uint32_t>(desc.Rotation); return false;
    }
    d.screen = desc.DesktopCoordinates;
    DEVMODEW display_mode{};
    display_mode.dmSize = sizeof(display_mode);
    if (EnumDisplaySettingsW(desc.DeviceName, ENUM_CURRENT_SETTINGS, &display_mode) &&
        (display_mode.dmFields & DM_DISPLAYFREQUENCY) && display_mode.dmDisplayFrequency > 1) {
        d.display_frequency_hz = display_mode.dmDisplayFrequency;
    }
    if (!o.roi_given) {
        o.x = d.screen.left; o.y = d.screen.top;
        o.width = d.screen.right - d.screen.left; o.height = d.screen.bottom - d.screen.top;
    }
    const int64_t right = static_cast<int64_t>(o.x) + o.width;
    const int64_t bottom = static_cast<int64_t>(o.y) + o.height;
    if (o.width <= 0 || o.height <= 0 || o.x < d.screen.left || o.y < d.screen.top ||
        right > d.screen.right || bottom > d.screen.bottom) {
        stage = "roi_outside_primary"; code = 0; return false;
    }
    const uint64_t bytes = static_cast<uint64_t>(o.width) * static_cast<uint64_t>(o.height) * 4;
    if (bytes > kPixelBudget || bytes > std::numeric_limits<DWORD>::max() - 54u) {
        stage = "roi_exceeds_pixel_budget"; code = 0; return false;
    }

    const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    D3D_FEATURE_LEVEL chosen{};
    hr = D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                           D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, ARRAYSIZE(levels),
                           D3D11_SDK_VERSION, d.device.GetAddressOf(), &chosen, d.context.GetAddressOf());
    if (FAILED(hr)) { stage = "D3D11CreateDevice"; code = static_cast<uint32_t>(hr); return false; }
    ComPtr<IDXGIOutput1> output1;
    hr = output.As(&output1);
    if (FAILED(hr)) { stage = "IDXGIOutput1"; code = static_cast<uint32_t>(hr); return false; }
    hr = output1->DuplicateOutput(d.device.Get(), d.duplication.GetAddressOf());
    if (FAILED(hr)) { stage = "DuplicateOutput"; code = static_cast<uint32_t>(hr); return false; }
    d.duplication->GetDesc(&d.duplication_desc);
    if ((d.duplication_desc.Rotation != DXGI_MODE_ROTATION_IDENTITY &&
         d.duplication_desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED) ||
        d.duplication_desc.ModeDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM ||
        d.duplication_desc.ModeDesc.Width != static_cast<UINT>(d.screen.right - d.screen.left) ||
        d.duplication_desc.ModeDesc.Height != static_cast<UINT>(d.screen.bottom - d.screen.top)) {
        stage = "unsupported_duplication_geometry_or_format"; code = 0; return false;
    }
    D3D11_TEXTURE2D_DESC texture{};
    texture.Width = static_cast<UINT>(o.width); texture.Height = static_cast<UINT>(o.height);
    texture.MipLevels = 1; texture.ArraySize = 1;
    texture.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    texture.SampleDesc.Count = 1;
    texture.Usage = D3D11_USAGE_STAGING;
    texture.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    hr = d.device->CreateTexture2D(&texture, nullptr, d.staging.GetAddressOf());
    if (FAILED(hr)) { stage = "CreateTexture2D"; code = static_cast<uint32_t>(hr); return false; }
    return true;
}

std::string frame_name(uint64_t sequence) {
    char name[48]{};
    std::snprintf(name, sizeof(name), "frame-%010llu.bmp", static_cast<unsigned long long>(sequence));
    return name;
}

bool save_bmp(const std::wstring& dir, const std::string& name, int width, int height,
              const std::vector<unsigned char>& pixels, DWORD& error) {
    std::wstring wide_name(name.begin(), name.end());
    const std::wstring path = path_join(dir, wide_name);
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                           CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) { error = GetLastError(); return false; }
    BITMAPFILEHEADER file{};
    BITMAPINFOHEADER info{};
    file.bfType = 0x4d42;
    file.bfOffBits = sizeof(file) + sizeof(info);
    file.bfSize = file.bfOffBits + static_cast<DWORD>(pixels.size());
    info.biSize = sizeof(info);
    info.biWidth = width;
    info.biHeight = -height; // top-down BGRA; BI_RGB readers ignore the alpha byte
    info.biPlanes = 1;
    info.biBitCount = 32;
    info.biCompression = BI_RGB;
    info.biSizeImage = static_cast<DWORD>(pixels.size());
    bool ok = write_all(h, &file, sizeof(file), error) &&
              write_all(h, &info, sizeof(info), error) &&
              write_all(h, pixels.data(), pixels.size(), error);
    if (!CloseHandle(h) && ok) { error = GetLastError(); ok = false; }
    if (!ok) DeleteFileW(path.c_str());
    return ok;
}

std::string rect_json(const Options& o);
std::string roi_json(const Options& o);

struct Record {
    // Frame prefix has no closing brace; non-frame lines are complete JSON.
    std::string line;
    bool frame = false;
    uint64_t sequence = 0;
    int64_t present_qpc = 0;
    int64_t acquired_qpc = 0;
    bool has_unseen_updates = false;
    std::string status;
    uint32_t error = 0;
    uint64_t reserved_bytes = 0;
    std::vector<unsigned char> pixels;
};

class Writer {
public:
    Writer(HANDLE journal, const Options& options, RECT screen, DWORD refresh_hz, int64_t frequency)
        : journal_(journal), options_(options), screen_(screen), refresh_hz_(refresh_hz), frequency_(frequency),
          thread_(&Writer::run_guarded, this) {}
    ~Writer() { cancel_ready(); finish(); }
    Writer(const Writer&) = delete;
    Writer& operator=(const Writer&) = delete;

    bool reserve(uint64_t bytes, uint64_t& pending) {
        std::lock_guard<std::mutex> lock(mutex_);
        pending = pending_bytes_;
        if (failed_.load() || bytes > kPixelBudget - pending_bytes_) return false;
        pending_bytes_ += bytes;
        high_bytes_ = std::max(high_bytes_, pending_bytes_);
        pending = pending_bytes_;
        return true;
    }
    void unreserve(uint64_t bytes) {
        std::lock_guard<std::mutex> lock(mutex_);
        pending_bytes_ -= bytes;
    }
    bool push(Record&& record) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (failed_.load() || queue_.size() >= kRecordBudget) return false;
        queue_.push_back(std::move(record));
        high_records_ = std::max(high_records_, queue_.size());
        changed_.notify_one();
        return true;
    }
    int first_result() const { return first_result_.load(); } // 0 pending, 1 ready published, -1 failed
    int64_t ready_qpc() const { return ready_qpc_.load(); }
    int64_t published_qpc() const { return published_qpc_.load(); }
    // Coordinate cancellation with the first-frame publication. Never publish
    // ready after the capture loop has decided that startup failed or timed out.
    bool cancel_ready() {
        std::lock_guard<std::mutex> lock(ready_mutex_);
        if (first_result_.load() == 1) return false;
        ready_cancelled_ = true;
        return true;
    }
    bool failed() const { return failed_.load(); }
    void finish() {
        if (!thread_.joinable()) return;
        { std::lock_guard<std::mutex> lock(mutex_); done_ = true; }
        changed_.notify_one();
        thread_.join();
    }
    uint64_t saved() const { return saved_; }
    uint64_t bmp_files_written() const { return bmp_files_written_; }
    uint64_t deduplicated() const { return deduplicated_; }
    uint64_t write_failed() const { return write_failed_; }
    uint64_t aborted() const { return aborted_; }
    uint64_t journal_lost_records() const { return journal_lost_records_; }
    uint64_t journal_lost_frames() const { return journal_lost_frames_; }
    uint64_t high_bytes() const { return high_bytes_; }
    size_t high_records() const { return high_records_; }
    uint32_t writer_error() const { return writer_error_; }
    const std::string& writer_stage() const { return writer_stage_; }

private:
    void run_guarded() noexcept {
        try {
            run();
        } catch (...) {
            // A writer exception is fatal; any currently processed record may
            // be missing. Never let an exception terminate the process silently.
            try { writer_stage_ = "writer_exception"; } catch (...) {}
            writer_error_ = static_cast<uint32_t>(E_FAIL);
            int expected = 0;
            first_result_.compare_exchange_strong(expected, -1);
            failed_.store(true);
            try {
                std::lock_guard<std::mutex> lock(mutex_);
                journal_lost_records_ = queue_.size();
                for (const auto& pending : queue_) {
                    if (pending.frame) ++journal_lost_frames_;
                    pending_bytes_ -= pending.reserved_bytes;
                }
                queue_.clear();
            } catch (...) {}
        }
    }
    void run() {
        bool abort_images = false;
        const uint64_t frame_bytes = static_cast<uint64_t>(options_.width) * options_.height * 4;
        // Retain at most one reference frame, and only when a second frame can
        // still fit in the pixel budget. Its reservation remains charged.
        const bool dedup_enabled = frame_bytes <= kPixelBudget / 2;
        std::vector<unsigned char> previous_pixels;
        std::string previous_file;
        uint64_t previous_sequence = 0, previous_reservation = 0;
        auto discard_previous = [&] {
            if (previous_reservation) {
                std::vector<unsigned char>().swap(previous_pixels);
                unreserve(previous_reservation);
                previous_reservation = 0;
                previous_sequence = 0;
                previous_file.clear();
            }
        };
        for (;;) {
            Record record;
            {
                std::unique_lock<std::mutex> lock(mutex_);
                changed_.wait(lock, [this] { return done_ || !queue_.empty(); });
                if (queue_.empty()) { if (done_) break; else continue; }
                record = std::move(queue_.front());
                queue_.pop_front();
            }
            bool image_ok = false;
            if (record.frame) {
                std::string file = "null";
                bool deduplicated = false;
                uint64_t bitmap_sequence = 0;
                // Unknown intermediate updates and dropped frames break the
                // equality chain; never infer what those unseen frames showed.
                if (record.has_unseen_updates || record.pixels.empty() || abort_images) discard_previous();
                if (!record.pixels.empty() && !abort_images) {
                    if (dedup_enabled && !previous_pixels.empty() && record.pixels == previous_pixels) {
                        image_ok = true; ++saved_; ++deduplicated_;
                        deduplicated = true; record.status = "saved";
                        bitmap_sequence = previous_sequence;
                        file = "\"" + previous_file + "\"";
                    } else {
                        DWORD image_error = 0;
                        const std::string name = frame_name(record.sequence);
                        if (save_bmp(options_.output, name, options_.width, options_.height, record.pixels, image_error)) {
                            image_ok = true; ++saved_; ++bmp_files_written_; record.status = "saved";
                            bitmap_sequence = record.sequence;
                            file = "\"" + name + "\"";
                            if (dedup_enabled) {
                                previous_file = name;
                                previous_sequence = record.sequence;
                                const uint64_t old_reservation = previous_reservation;
                                previous_pixels = std::move(record.pixels);
                                previous_reservation = record.reserved_bytes;
                                record.reserved_bytes = 0;
                                if (old_reservation) unreserve(old_reservation);
                            }
                        } else {
                            ++write_failed_; record.status = "write_error"; record.error = image_error;
                            writer_stage_ = "save_bmp"; writer_error_ = image_error;
                            abort_images = true;
                            discard_previous();
                        }
                    }
                } else if (!record.pixels.empty()) {
                    ++aborted_; record.status = "writer_aborted";
                }
                record.line += ",\"status\":\"" + record.status + "\",\"file\":" + file;
                record.line += std::string(",\"deduplicated\":") + (deduplicated ? "true" : "false");
                record.line += ",\"bitmap_sequence\":" + (image_ok ? std::to_string(bitmap_sequence) : "null");
                if (record.error) record.line += ",\"error_code\":\"" + hex32(record.error) + "\"";
                record.line += "}";
            }
            record.line += "\n";
            DWORD error = 0;
            if (!write_all(journal_, record.line.data(), record.line.size(), error)) {
                writer_stage_ = "write_frames_jsonl"; writer_error_ = error;
                failed_.store(true);
                if (record.sequence == 1) first_result_.store(-1);
                if (record.reserved_bytes) {
                    std::vector<unsigned char>().swap(record.pixels);
                    unreserve(record.reserved_bytes);
                }
                {
                    std::lock_guard<std::mutex> lock(mutex_);
                    journal_lost_records_ = 1 + queue_.size();
                    journal_lost_frames_ = record.frame ? 1 : 0;
                    for (const auto& pending : queue_) {
                        if (pending.frame) ++journal_lost_frames_;
                        pending_bytes_ -= pending.reserved_bytes;
                    }
                    queue_.clear();
                }
                break;
            }
            // The first row and BMP must be readable before ready is published.
            // Publishing on this thread keeps disk flushes off the capture loop.
            if (record.frame && record.sequence == 1) {
                if (image_ok && FlushFileBuffers(journal_)) {
                    std::lock_guard<std::mutex> ready_lock(ready_mutex_);
                    if (!ready_cancelled_) {
                        const int64_t before_publish = qpc();
                        std::ostringstream doc;
                        doc << "{\"version\":1,\"qpc_hz\":" << frequency_ << ",\"ready_qpc\":" << before_publish
                            << ",\"roi\":" << roi_json(options_) << ",\"rect\":" << rect_json(options_)
                            << ",\"primary_rect\":{\"left\":" << screen_.left << ",\"top\":" << screen_.top
                            << ",\"right\":" << screen_.right << ",\"bottom\":" << screen_.bottom << "}"
                            << ",\"first_present_qpc\":" << record.present_qpc
                            << ",\"first_acquired_qpc\":" << record.acquired_qpc
                            << ",\"first_frame_kind\":\"" << (record.present_qpc ? "image_update" : "initial_snapshot") << "\""
                            << ",\"first_frame\":\"" << frame_name(1) << "\",\"duration_ms\":" << options_.duration_ms
                            << ",\"display_frequency_hz\":" << refresh_hz_
                            << ",\"separate_pointer_overlay_drawn\":false}\n";
                        DWORD ready_error = 0;
                        if (publish_json(options_.output, L"ready.json", doc.str(), ready_error)) {
                            ready_qpc_.store(before_publish);
                            published_qpc_.store(qpc());
                            first_result_.store(1);
                            stream_message(STD_OUTPUT_HANDLE, "{\"event\":\"ready\"}\n");
                        } else {
                            writer_stage_ = "publish_ready"; writer_error_ = ready_error;
                            first_result_.store(-1); abort_images = true;
                        }
                    } else {
                        first_result_.store(-1); abort_images = true;
                    }
                } else {
                    if (image_ok) { writer_stage_ = "flush_first_frame_row"; writer_error_ = GetLastError(); }
                    first_result_.store(-1);
                    abort_images = true;
                }
            }
            if (record.reserved_bytes) {
                std::vector<unsigned char>().swap(record.pixels);
                unreserve(record.reserved_bytes);
            }
            if (abort_images) failed_.store(true);
        }
        discard_previous();
    }

    HANDLE journal_;
    Options options_;
    RECT screen_{};
    DWORD refresh_hz_;
    int64_t frequency_;
    std::mutex ready_mutex_;
    bool ready_cancelled_ = false;
    std::atomic<int64_t> ready_qpc_{ 0 }, published_qpc_{ 0 };
    std::mutex mutex_;
    std::condition_variable changed_;
    std::deque<Record> queue_;
    uint64_t pending_bytes_ = 0, high_bytes_ = 0;
    size_t high_records_ = 0;
    bool done_ = false;
    std::atomic<bool> failed_{ false };
    std::atomic<int> first_result_{ 0 };
    uint64_t saved_ = 0, bmp_files_written_ = 0, deduplicated_ = 0;
    uint64_t write_failed_ = 0, aborted_ = 0;
    uint64_t journal_lost_records_ = 0, journal_lost_frames_ = 0;
    uint32_t writer_error_ = 0;
    std::string writer_stage_;
    std::thread thread_;
};

bool push_line(Writer& writer, std::string line) {
    Record r; r.line = std::move(line);
    return writer.push(std::move(r));
}

std::string error_line(const std::string& stage, uint32_t code, int64_t when) {
    std::ostringstream out;
    out << "{\"event\":\"error\",\"qpc\":" << when << ",\"stage\":\"" << stage
        << "\",\"code\":\"" << hex32(code) << "\"}";
    return out.str();
}

std::string rect_json(const Options& o) {
    std::ostringstream out;
    out << "{\"left\":" << o.x << ",\"top\":" << o.y << ",\"right\":"
        << static_cast<int64_t>(o.x) + o.width << ",\"bottom\":"
        << static_cast<int64_t>(o.y) + o.height << "}";
    return out.str();
}

std::string roi_json(const Options& o) {
    std::ostringstream out;
    out << "{\"x\":" << o.x << ",\"y\":" << o.y << ",\"width\":" << o.width
        << ",\"height\":" << o.height << "}";
    return out.str();
}

struct Counts {
    uint64_t frame_records = 0, images = 0, initial_snapshots = 0;
    uint64_t queue_dropped = 0, capture_failed = 0, unqueued_frame_records = 0;
    uint64_t accumulated_missing = 0, timeouts = 0, pointer_only = 0, no_image_update = 0, protected_frames = 0;
    int64_t last_present = 0, last_acquire_begin = 0, last_acquire = 0;
};

// After a directory is created, even initialization failures get a JSONL error
// and summary when the filesystem still permits writes.
void initial_failure(HANDLE journal, const Options& options, const std::string& stage, uint32_t code) {
    std::string line = error_line(stage, code, qpc()) + "\n";
    DWORD ignored = 0;
    if (journal != INVALID_HANDLE_VALUE) {
        write_all(journal, line.data(), line.size(), ignored);
        FlushFileBuffers(journal);
        CloseHandle(journal);
    }
    std::string summary = "{\"version\":1,\"status\":\"failed\",\"stage\":\"" + stage +
                          "\",\"code\":\"" + hex32(code) + "\"}\n";
    publish_json(options.output, L"summary.json", summary, ignored);
    stream_message(STD_ERROR_HANDLE, line);
}

int capture(const Options& original, int64_t frequency) {
    Options o = original;
    if (!CreateDirectoryW(o.output.c_str(), nullptr)) {
        const DWORD error = GetLastError();
        stream_message(STD_ERROR_HANDLE, error_line("create_new_output_directory", error, qpc()) + "\n");
        return 2;
    }
    const std::wstring journal_path = path_join(o.output, L"frames.jsonl");
    HANDLE journal = CreateFileW(journal_path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                                 CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (journal == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        initial_failure(INVALID_HANDLE_VALUE, o, "create_frames_jsonl", error);
        return 2;
    }
    Desktop d;
    std::string stage;
    uint32_t code = 0;
    if (!initialize_desktop(d, o, stage, code)) {
        initial_failure(journal, o, stage, code);
        return 2;
    }

    const uint64_t image_bytes = static_cast<uint64_t>(o.width) * o.height * 4;
    const int64_t initialization_qpc = qpc();
    const int64_t initial_deadline = initialization_qpc + frequency * kInitialTimeoutMs / 1000;
    int64_t ready_qpc = 0, ready_published_qpc = 0, deadline = 0;
    int64_t capture_end_qpc = 0;
    bool ready = false;
    bool stop = false;
    bool boundary_check_attempted = false;
    std::string boundary_check_result = "not_attempted";
    Counts counts;
    Writer writer(journal, o, d.screen, d.display_frequency_hz, frequency);
    {
        std::ostringstream line;
        line << "{\"event\":\"session\",\"version\":1,\"qpc_hz\":" << frequency
             << ",\"initialized_qpc\":" << initialization_qpc << ",\"duration_ms\":" << o.duration_ms
             << ",\"roi\":" << roi_json(o) << ",\"rect\":" << rect_json(o)
             << ",\"display_frequency_hz\":" << d.display_frequency_hz
             << ",\"dxgi_refresh_numerator\":" << d.duplication_desc.ModeDesc.RefreshRate.Numerator
             << ",\"dxgi_refresh_denominator\":" << d.duplication_desc.ModeDesc.RefreshRate.Denominator
             << ",\"deduplication_enabled\":" << (image_bytes <= kPixelBudget / 2 ? "true" : "false")
             << ",\"pixel_budget_bytes\":" << kPixelBudget << ",\"record_budget\":" << kRecordBudget
             << ",\"separate_pointer_overlay_drawn\":false}";
        if (!push_line(writer, line.str())) { stage = "journal_queue_full"; stop = true; }
    }

    while (!stop) {
        const int64_t now = qpc();
        if (writer.failed() || writer.first_result() < 0) { stage = "writer_failed"; break; }
        if (!ready && writer.first_result() == 1) {
            ready_qpc = writer.ready_qpc();
            ready_published_qpc = writer.published_qpc();
            deadline = ready_published_qpc + frequency * o.duration_ms / 1000;
            ready = true;
            std::ostringstream line;
            line << "{\"event\":\"ready\",\"ready_qpc\":" << ready_qpc
                 << ",\"published_qpc\":" << ready_published_qpc << ",\"deadline_qpc\":" << deadline << "}";
            if (!push_line(writer, line.str())) { stage = "journal_queue_full"; break; }
        }
        if (!ready && now >= initial_deadline) {
            if (writer.cancel_ready()) { stage = "initial_frame_timeout"; break; }
            continue; // The writer finished publication while cancellation waited.
        }
        bool boundary_check = false;
        if (ready && now >= deadline) {
            if (boundary_check_attempted) break;
            // Check once without waiting after the requested endpoint, so an
            // update pending while the last BMP was copied is not hidden.
            boundary_check = true;
            boundary_check_attempted = true;
        }

        const int64_t wait_start = qpc();
        DXGI_OUTDUPL_FRAME_INFO info{};
        ComPtr<IDXGIResource> resource;
        HRESULT hr = d.duplication->AcquireNextFrame(boundary_check ? 0 : kWaitMs, &info, resource.GetAddressOf());
        const int64_t acquired = qpc();
        counts.last_acquire_begin = wait_start;
        counts.last_acquire = acquired;
        if (boundary_check) boundary_check_result = hr == DXGI_ERROR_WAIT_TIMEOUT ? "timeout" :
                                                     FAILED(hr) ? "error" : "acquired";
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
            ++counts.timeouts;
            std::ostringstream line;
            line << "{\"event\":\"wait_timeout\",\"wait_start_qpc\":" << wait_start
                 << ",\"qpc\":" << acquired << ",\"boundary_check\":" << (boundary_check ? "true" : "false") << "}";
            if (!push_line(writer, line.str())) { stage = "journal_queue_full"; break; }
            continue;
        }
        if (FAILED(hr)) { stage = "AcquireNextFrame"; code = static_cast<uint32_t>(hr); break; }

        bool frame_released = false;
        const bool image_update = info.LastPresentTime.QuadPart != 0;
        // A pointer-only first acquisition still contains a desktop surface.
        // Save it as a baseline without inventing an image-present timestamp.
        if (!image_update && counts.frame_records != 0) {
            const bool pointer_update = info.LastMouseUpdateTime.QuadPart != 0;
            if (pointer_update) ++counts.pointer_only;
            else ++counts.no_image_update;
            std::ostringstream line;
            line << "{\"event\":\"" << (pointer_update ? "pointer_only" : "no_image_update")
                 << "\",\"acquire_begin_qpc\":" << wait_start << ",\"acquired_qpc\":" << acquired
                 << ",\"boundary_check\":" << (boundary_check ? "true" : "false")
                 << ",\"mouse_update_qpc\":" << info.LastMouseUpdateTime.QuadPart
                 << ",\"accumulated_frames\":" << info.AccumulatedFrames << ",\"pointer_visible\":";
            if (pointer_update) line << (info.PointerPosition.Visible ? "true" : "false");
            else line << "null";
            line << "}";
            if (!push_line(writer, line.str())) { stage = "journal_queue_full"; stop = true; }
        } else {
            const uint64_t sequence = ++counts.frame_records;
            if (image_update) ++counts.images;
            else {
                ++counts.initial_snapshots;
                if (info.LastMouseUpdateTime.QuadPart) ++counts.pointer_only;
                else ++counts.no_image_update;
            }
            const uint64_t missed = image_update && info.AccumulatedFrames > 1 ? info.AccumulatedFrames - 1ull : 0;
            counts.accumulated_missing += missed;
            if (info.ProtectedContentMaskedOut) ++counts.protected_frames;
            HWND foreground = GetForegroundWindow();
            DWORD foreground_pid = 0;
            if (foreground) GetWindowThreadProcessId(foreground, &foreground_pid);
            const int64_t foreground_qpc = qpc();
            Record record;
            record.frame = true; record.sequence = sequence;
            record.present_qpc = info.LastPresentTime.QuadPart;
            record.acquired_qpc = acquired;
            record.has_unseen_updates = missed != 0;
            uint64_t pending = 0;
            const bool reserved = writer.reserve(image_bytes, pending);
            std::ostringstream line;
            line << "{\"event\":\"" << (image_update ? "frame" : "baseline") << "\",\"sequence\":" << sequence
                 << ",\"present_qpc\":" << info.LastPresentTime.QuadPart
                 << ",\"previous_present_qpc\":" << counts.last_present
                 << ",\"acquire_begin_qpc\":" << wait_start << ",\"acquired_qpc\":" << acquired
                 << ",\"boundary_check\":" << (boundary_check ? "true" : "false")
                 << ",\"accumulated_frames\":" << info.AccumulatedFrames
                 << ",\"missed_image_updates\":" << missed
                 << ",\"rects_coalesced\":" << (info.RectsCoalesced ? "true" : "false")
                 << ",\"protected_content_masked_out\":" << (info.ProtectedContentMaskedOut ? "true" : "false")
                 << ",\"mouse_update_qpc\":" << info.LastMouseUpdateTime.QuadPart
                 << ",\"foreground_hwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(foreground)) << "\""
                 << ",\"foreground_pid\":" << foreground_pid << ",\"foreground_sample_qpc\":" << foreground_qpc
                 << ",\"ready_observed_by_capture\":" << (ready ? "true" : "false")
                 << ",\"pending_pixel_bytes\":" << pending;
            record.line = line.str();
            counts.last_present = info.LastPresentTime.QuadPart;
            if (!reserved) {
                ++counts.queue_dropped;
                record.status = "queue_full";
            } else {
                record.reserved_bytes = image_bytes;
                ComPtr<ID3D11Texture2D> source;
                hr = resource.As(&source);
                if (SUCCEEDED(hr)) {
                    D3D11_TEXTURE2D_DESC desc{};
                    source->GetDesc(&desc);
                    if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM ||
                        desc.Width != d.duplication_desc.ModeDesc.Width ||
                        desc.Height != d.duplication_desc.ModeDesc.Height) hr = E_UNEXPECTED;
                }
                if (SUCCEEDED(hr)) {
                    D3D11_BOX box{};
                    box.left = static_cast<UINT>(o.x - d.screen.left);
                    box.top = static_cast<UINT>(o.y - d.screen.top);
                    box.right = box.left + static_cast<UINT>(o.width);
                    box.bottom = box.top + static_cast<UINT>(o.height);
                    box.front = 0; box.back = 1;
                    d.context->CopySubresourceRegion(d.staging.Get(), 0, 0, 0, 0, source.Get(), 0, &box);
                    D3D11_MAPPED_SUBRESOURCE mapped{};
                    hr = d.context->Map(d.staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
                    if (SUCCEEDED(hr)) {
                        try {
                            record.pixels.resize(static_cast<size_t>(image_bytes));
                            const size_t row_bytes = static_cast<size_t>(o.width) * 4;
                            for (int y = 0; y < o.height; ++y) {
                                std::memcpy(record.pixels.data() + static_cast<size_t>(y) * row_bytes,
                                            static_cast<const unsigned char*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                                            row_bytes);
                            }
                        } catch (const std::bad_alloc&) { hr = E_OUTOFMEMORY; }
                        d.context->Unmap(d.staging.Get(), 0);
                    }
                }
                if (FAILED(hr)) {
                    ++counts.capture_failed;
                    record.status = "capture_error"; record.error = static_cast<uint32_t>(hr);
                    record.pixels.clear();
                    stage = "capture_image"; code = static_cast<uint32_t>(hr); stop = true;
                }
            }
            // The writer must not publish ready for frame 1 until the acquired
            // surface has also been released successfully for the next acquire.
            hr = d.duplication->ReleaseFrame();
            frame_released = true;
            if (FAILED(hr)) {
                stage = "ReleaseFrame"; code = static_cast<uint32_t>(hr); stop = true;
                if (!ready) writer.cancel_ready();
            }
            if (!writer.push(std::move(record))) {
                if (reserved) {
                    std::vector<unsigned char>().swap(record.pixels);
                    writer.unreserve(image_bytes);
                }
                ++counts.unqueued_frame_records;
                stage = "journal_queue_full_or_writer_failed"; stop = true;
            }
        }
        if (!frame_released) {
            hr = d.duplication->ReleaseFrame();
            if (FAILED(hr)) { stage = "ReleaseFrame"; code = static_cast<uint32_t>(hr); stop = true; }
        }
    }
    // If startup failed while the writer was processing frame 1, prevent a
    // late ready file from starting a probe after acquisition has stopped.
    if (!ready && !writer.cancel_ready()) {
        ready = true;
        ready_qpc = writer.ready_qpc();
        ready_published_qpc = writer.published_qpc();
        deadline = ready_published_qpc + frequency * o.duration_ms / 1000;
    }
    capture_end_qpc = qpc();
    if (!stage.empty()) push_line(writer, error_line(stage, code, capture_end_qpc));
    {
        std::ostringstream line;
        line << "{\"event\":\"capture_end\",\"qpc\":" << capture_end_qpc
             << ",\"last_acquire_qpc\":" << counts.last_acquire << "}";
        push_line(writer, line.str());
    }
    writer.finish();
    if (writer.failed() && stage.empty()) stage = "writer_failed";
    if (writer.failed() && code == 0) code = writer.writer_error();
    auto incomplete = [&] {
        return !stage.empty() || !ready || counts.queue_dropped || counts.capture_failed ||
               counts.unqueued_frame_records || counts.accumulated_missing || counts.protected_frames ||
               writer.write_failed() || writer.aborted() || writer.journal_lost_records();
    };
    auto make_summary = [&] {
        std::ostringstream summary;
        summary << "{\"version\":1,\"status\":\"" << (incomplete() ? "incomplete" : "no_reported_loss")
                << "\",\"coverage\":\"observed_desktop_image_updates_only\""
                << ",\"qpc_hz\":" << frequency << ",\"roi\":" << roi_json(o)
                << ",\"ready_qpc\":" << ready_qpc << ",\"ready_published_qpc\":" << ready_published_qpc
                << ",\"deadline_qpc\":" << deadline << ",\"capture_end_qpc\":" << capture_end_qpc
                << ",\"last_acquire_begin_qpc\":" << counts.last_acquire_begin
                << ",\"last_acquire_qpc\":" << counts.last_acquire << ",\"last_present_qpc\":" << counts.last_present
                << ",\"boundary_check_attempted\":" << (boundary_check_attempted ? "true" : "false")
                << ",\"boundary_check_result\":\"" << boundary_check_result << "\""
                << ",\"image_updates\":" << counts.images << ",\"initial_snapshots\":" << counts.initial_snapshots
                << ",\"frame_records\":" << counts.frame_records << ",\"saved_frames\":" << writer.saved()
                << ",\"represented_frames\":" << writer.saved() << ",\"bmp_files_written\":" << writer.bmp_files_written()
                << ",\"deduplicated_frames\":" << writer.deduplicated()
                << ",\"deduplication_enabled\":" << (image_bytes <= kPixelBudget / 2 ? "true" : "false")
                << ",\"dxgi_accumulated_missing_updates\":" << counts.accumulated_missing
                << ",\"queue_dropped_frames\":" << counts.queue_dropped << ",\"capture_failed_frames\":" << counts.capture_failed
                << ",\"unqueued_frame_records\":" << counts.unqueued_frame_records
                << ",\"journal_lost_records\":" << writer.journal_lost_records()
                << ",\"journal_lost_frame_records\":" << writer.journal_lost_frames()
                << ",\"write_failed_frames\":" << writer.write_failed() << ",\"writer_aborted_frames\":" << writer.aborted()
                << ",\"wait_timeouts\":" << counts.timeouts << ",\"pointer_only_updates\":" << counts.pointer_only
                << ",\"no_image_update_events\":" << counts.no_image_update
                << ",\"protected_frames\":" << counts.protected_frames << ",\"peak_pending_pixel_bytes\":" << writer.high_bytes()
                << ",\"peak_queued_records\":" << writer.high_records() << ",\"pixel_budget_bytes\":" << kPixelBudget
                << ",\"record_budget\":" << kRecordBudget << ",\"stage\":\"" << stage << "\",\"code\":\"" << hex32(code)
                << "\",\"writer_stage\":\"" << writer.writer_stage() << "\",\"writer_code\":\"" << hex32(writer.writer_error())
                << "\",\"separate_pointer_overlay_drawn\":false}\n";
        return summary.str();
    };
    // A synchronous final record can still report a full producer queue after
    // the writer has drained it. summary.json is authoritative if a final flush fails.
    std::string final_record = make_summary();
    final_record.insert(1, "\"event\":\"summary\",");
    DWORD error = 0;
    if (!write_all(journal, final_record.data(), final_record.size(), error)) {
        if (stage.empty()) { stage = "write_final_summary_record"; code = error; }
        stream_message(STD_ERROR_HANDLE, error_line("write_final_summary_record", error, qpc()) + "\n");
    }
    if (!FlushFileBuffers(journal)) {
        error = GetLastError();
        if (stage.empty()) { stage = "flush_frames_jsonl"; code = error; }
        stream_message(STD_ERROR_HANDLE, error_line("flush_frames_jsonl", error, qpc()) + "\n");
    }
    if (!CloseHandle(journal)) {
        error = GetLastError();
        if (stage.empty()) { stage = "close_frames_jsonl"; code = error; }
        stream_message(STD_ERROR_HANDLE, error_line("close_frames_jsonl", error, qpc()) + "\n");
    }
    const std::string summary = make_summary();
    DWORD summary_error = 0;
    if (!publish_json(o.output, L"summary.json", summary, summary_error)) {
        stream_message(STD_ERROR_HANDLE, error_line("publish_summary", summary_error, qpc()) + "\n");
        return 2;
    }
    stream_message(STD_OUTPUT_HANDLE, summary);
    return incomplete() ? 2 : 0;
}

} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    int argc = 0;
    wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return 2;
    Options options;
    bool help = false;
    bool valid = parse_options(argc, argv, options, help);
    LocalFree(argv);
    if (help || !valid) {
        const std::string usage =
            "Usage: startup-desktop-capture.exe --output NEW_DIRECTORY [--duration-ms 8000] [--roi x,y,w,h]\n"
            "ROI uses physical desktop pixels on the primary monitor; default is the full primary output.\n"
            "Duration is 1..60000 ms after ready is published; output parent must already exist.\n";
        stream_message(help ? STD_OUTPUT_HANDLE : STD_ERROR_HANDLE, usage);
        return help ? 0 : 2;
    }
    LARGE_INTEGER frequency{};
    if (!QueryPerformanceFrequency(&frequency) || frequency.QuadPart <= 0 || !qpc()) {
        stream_message(STD_ERROR_HANDLE, "QueryPerformanceCounter/Frequency unavailable\n");
        return 2;
    }
    try {
        return capture(options, frequency.QuadPart);
    } catch (...) {
        stream_message(STD_ERROR_HANDLE, "{\"event\":\"error\",\"stage\":\"unhandled_capture_exception\"}\n");
        return 2;
    }
}
