// One isolated EXE Shell launch. The bench builds this file with MSVC x64.
// Reuse the repository's primary-output/DPI/format checks and top-down BMP
// writer. Its general-purpose desktop recorder is deliberately not started:
// no pre-launch screenshot, desktop background or foreign window goes to disk.
// A recorder is built for one mode only. The observation binary must not
// contain any injection or UIA navigation path, even on error or cleanup.
#if defined(CONTINUITY_OBSERVE_ONLY) == defined(CONTINUITY_EXCLUSIVE_DESKTOP)
#error Select exactly one continuity recorder mode
#endif
#define wWinMain unusedRecorderMain
#include "startup-desktop-capture.cpp"
#undef wWinMain
#include <dwmapi.h>
#include <tlhelp32.h>
#include <UIAutomation.h>
#include <richedit.h>
#include <fstream>
#include <set>
#include <stdexcept>
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "ole32.lib")

namespace continuity {
using Time = int64_t;
Time hz;
Time deadline(int ms) { return qpc() + ms * hz / 1000; }
struct Stop { const char* reason; int code; };
void need(bool ok, const char* reason, int code = 2) { if (!ok) throw Stop{reason, code}; }
struct Handle {
    HANDLE h = nullptr;
    ~Handle() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
};
uint64_t ticks(FILETIME ft) { return (uint64_t(ft.dwHighDateTime) << 32) | ft.dwLowDateTime; }
uint64_t clockTime() { FILETIME ft; GetSystemTimePreciseAsFileTime(&ft); return ticks(ft); }
uint64_t creation(HANDLE process) {
    FILETIME a{}, b{}, c{}, d{};
    return GetProcessTimes(process, &a, &b, &c, &d) ? ticks(a) : 0;
}
DWORD pidOf(HWND w) { DWORD pid = 0; if (w) GetWindowThreadProcessId(w, &pid); return pid; }
bool isClass(HWND w, const wchar_t* name) {
    wchar_t cls[120]{};
    return GetClassNameW(w, cls, ARRAYSIZE(cls)) && !wcscmp(cls, name);
}
enum class Visibility { visible, hidden, unknown };
Visibility visibility(HWND w) {
    if (!IsWindow(w)) return Visibility::unknown;
    if (!IsWindowVisible(w) || IsIconic(w)) return Visibility::hidden;
    DWORD cloak = 0;
    if (FAILED(DwmGetWindowAttribute(w, DWMWA_CLOAKED, &cloak, sizeof(cloak)))) return Visibility::unknown;
    return cloak ? Visibility::hidden : Visibility::visible;
}
bool shown(HWND w) { return visibility(w) == Visibility::visible; }
RECT client(HWND w) {
    RECT r{}; POINT origin{};
    if (!GetClientRect(w, &r) || !ClientToScreen(w, &origin)) return {};
    OffsetRect(&r, origin.x, origin.y);
    return r;
}
int width(RECT r) { return r.right - r.left; }
int height(RECT r) { return r.bottom - r.top; }
std::string box(RECT r) {
    return "[" + std::to_string(r.left) + "," + std::to_string(r.top) + "," +
           std::to_string(r.right) + "," + std::to_string(r.bottom) + "]";
}
struct Windows {
    DWORD pid;
    HWND hint = nullptr, main = nullptr, parent = nullptr;
    bool uncertain = false;
    static BOOL CALLBACK visit(HWND w, LPARAM param) {
        auto& s = *reinterpret_cast<Windows*>(param);
        if (s.pid && pidOf(w) == s.pid) {
            const bool hint = isClass(w, L"InkstoneStartupFrame");
            if (!hint && !isClass(w, L"Tauri Window")) return TRUE;
            if (!hint) s.parent = w; // Includes a hidden or DWM-cloaked Tauri parent.
            const auto state = visibility(w);
            HWND& visible = hint ? s.hint : s.main;
            if (state == Visibility::unknown || pidOf(w) != s.pid || (state == Visibility::visible && visible))
                s.uncertain = true;
            else if (state == Visibility::visible) visible = w;
        }
        return TRUE;
    }
    bool refresh() { return EnumWindows(visit, reinterpret_cast<LPARAM>(this)) != FALSE; }
};
// Aggregate encounters during the capture worker's checks, not frames or
// distinct HWNDs. Never retain identities or geometry of other programs.
struct OverlayChecks {
    unsigned minimized = 0, cloaked = 0, emptyBounds = 0, emptyRegion = 0, regionMiss = 0, zeroAlpha = 0;
    unsigned overlaps = 0, unknown = 0;
    std::string json() const {
        std::ostringstream out;
        out << "{\"minimized\":" << minimized << ",\"cloaked\":" << cloaked << ",\"emptyBounds\":" << emptyBounds
            << ",\"emptyRegion\":" << emptyRegion << ",\"regionMiss\":" << regionMiss << ",\"zeroAlpha\":" << zeroAlpha
            << ",\"overlaps\":" << overlaps << ",\"unknown\":" << unknown << "}";
        return out.str();
    }
};
struct Region {
    HRGN h;
    ~Region() { if (h) DeleteObject(h); }
};
// GetWindowRgn returns ERROR both on failure and for ordinary windows with
// no explicit region. Only a successful NULLREGION result proves emptiness.
int regionIntersection(HRGN shape, int type, RECT window, RECT hit, LONG_PTR style) {
    if (type == NULLREGION) return NULLREGION;
    if (!shape || (type != SIMPLEREGION && type != COMPLEXREGION) || (style & WS_EX_LAYOUTRTL)) return ERROR;
    // Regions use 27-bit signed coordinates relative to the window origin.
    if (int64_t(hit.right) - window.left >= (1 << 26) || int64_t(hit.bottom) - window.top >= (1 << 26)) return ERROR;
    Region crop{CreateRectRgn(hit.left - window.left, hit.top - window.top,
                              hit.right - window.left, hit.bottom - window.top)};
    return crop.h ? CombineRgn(crop.h, crop.h, shape, RGN_AND) : ERROR;
}
struct OverlayInfo {
    bool visible = true, minimized = false, cloaked = false, boundsKnown = false;
    RECT bounds{};
    bool styleKnown = false, alphaKnown = false;
    LONG_PTR style = 0;
    BYTE alpha = 255;
    DWORD flags = 0;
    int region = ERROR;
};
// The accessor only queries styles and shape after positive-area overlap.
// Tests supply synthetic results without querying any actual desktop HWND.
template<class Query>
const char* overlayBlock(RECT area, OverlayInfo info, Query query, OverlayChecks& counts) {
    if (!info.visible) return nullptr;
    if (info.minimized) { ++counts.minimized; return nullptr; }
    if (info.cloaked) { ++counts.cloaked; return nullptr; }
    if (!info.boundsKnown) { ++counts.unknown; return "overlay_bounds_unavailable"; }
    const auto& r = info.bounds;
    if (r.left > r.right || r.top > r.bottom) { ++counts.unknown; return "overlay_bounds_invalid"; }
    if (IsRectEmpty(&r)) { ++counts.emptyBounds; return nullptr; }
    RECT hit{};
    if (!IntersectRect(&hit, &area, &r)) return nullptr;
    Region shape{CreateRectRgn(0, 0, 0, 0)};
    query(info, shape.h);
    if (!info.styleKnown) { ++counts.unknown; return "overlay_style_unavailable"; }
    const bool layered = (info.style & WS_EX_LAYERED) != 0;
    // A click-through style, color key or unknown per-pixel alpha is not a
    // guarantee of invisibility. Only explicit, uniform alpha zero qualifies.
    if (layered && info.alphaKnown && (info.flags & LWA_ALPHA) && info.alpha == 0) {
        ++counts.zeroAlpha; return nullptr;
    }
    const int intersection = regionIntersection(shape.h, info.region, r, hit, info.style);
    if (intersection == NULLREGION) {
        if (info.region == NULLREGION) ++counts.emptyRegion;
        else ++counts.regionMiss;
        return nullptr;
    }
    if (layered && (!info.alphaKnown || !(info.flags & LWA_ALPHA))) {
        ++counts.unknown; return "overlay_layered_unknown";
    }
    if (intersection == ERROR) { ++counts.unknown; return "overlay_no_region_or_unknown"; }
    ++counts.overlaps;
    return "overlay";
}
const char* obstruction(HWND w, RECT r, OverlayChecks* worker = nullptr) {
    OverlayChecks scratch;
    auto& counts = worker ? *worker : scratch;
    if (!w || !shown(w) || IsRectEmpty(&r)) return "window_not_shown";
    HWND above = w;
    for (unsigned n = 0; n < 512; ++n) {
        SetLastError(ERROR_SUCCESS);
        above = GetWindow(above, GW_HWNDPREV);
        if (!above) {
            if (GetLastError() != ERROR_SUCCESS) return "z_order_unavailable";
            const LONG dx = std::min<LONG>(16, width(r) / 4), dy = std::min<LONG>(16, height(r) / 4);
            const POINT points[]{{r.left + dx, r.top + dy}, {r.right - 1 - dx, r.top + dy},
                {r.left + dx, r.bottom - 1 - dy}, {r.right - 1 - dx, r.bottom - 1 - dy},
                {r.left + width(r) / 2, r.top + height(r) / 2}};
            for (POINT p : points) {
                HWND hit = WindowFromPoint(p);
                if (!hit || GetAncestor(hit, GA_ROOT) != w) return "point_ownership";
            }
            return nullptr;
        }
        if (!IsWindow(above)) return "z_order_changed";
        OverlayInfo info;
        info.visible = IsWindowVisible(above) != FALSE;
        info.minimized = info.visible && IsIconic(above);
        if (info.visible && !info.minimized) {
            DWORD cloak = 0;
            info.cloaked = SUCCEEDED(DwmGetWindowAttribute(above, DWMWA_CLOAKED, &cloak, sizeof(cloak))) && cloak;
            if (!info.cloaked) info.boundsKnown = GetWindowRect(above, &info.bounds) != FALSE;
        }
        auto query = [above](OverlayInfo& result, HRGN shape) {
            SetLastError(ERROR_SUCCESS);
            result.style = GetWindowLongPtrW(above, GWL_EXSTYLE);
            result.styleKnown = result.style || GetLastError() == ERROR_SUCCESS;
            if (result.style & WS_EX_LAYERED)
                result.alphaKnown = GetLayeredWindowAttributes(above, nullptr, &result.alpha, &result.flags) != FALSE;
            if (shape) result.region = GetWindowRgn(above, shape);
        };
        if (const auto reason = overlayBlock(r, info, query, counts)) return reason;
        if (!IsWindow(above)) return "z_order_changed";
    }
    return "unstable_z_order";
}
bool clear(HWND w, RECT r) { return !obstruction(w, r); }
struct BodySurface {
    HWND hwnd = nullptr;
    RECT rect{};
    bool same(const BodySurface& other) const {
        return hwnd && hwnd == other.hwnd && EqualRect(&rect, &other.rect);
    }
};
// Only the direct, same-process MSFTEDIT child can be the native editor.
// A WebView accessibility tree or a hidden Rich Edit behind it cannot qualify.
BodySurface richSurface(HWND parent, DWORD pid) {
    if (!parent || !pid || pidOf(parent) != pid) return {};
    const HWND edit = FindWindowExW(parent, nullptr, L"RICHEDIT50W", nullptr);
    if (!edit || pidOf(edit) != pid || GetParent(edit) != parent || !IsWindowVisible(edit) ||
        GetWindowThreadProcessId(parent, nullptr) != GetWindowThreadProcessId(edit, nullptr) ||
        FindWindowExW(parent, edit, L"RICHEDIT50W", nullptr)) return {};
    const auto style = GetWindowLongPtrW(edit, GWL_STYLE);
    if (!(style & WS_CHILD) || !(style & ES_MULTILINE)) return {};
    RECT body = client(edit), outer = client(parent), hit{};
    if (width(body) < 100 || height(body) < 40 || !IntersectRect(&hit, &body, &outer) || !EqualRect(&hit, &body)) return {};
    for (LONG y : {body.top + 8, body.top + height(body) / 2, body.bottom - 8}) {
        for (LONG x : {body.left + 8, body.left + width(body) / 2, body.right - 8})
            if (WindowFromPoint({x, y}) != edit) return {};
    }
    return {edit, body};
}
struct Witness {
    BodySurface body;
    DWORD owner = 0;
    HWND window = nullptr;
    RECT rect{};
    UINT dpi = 0;
    Time at = 0;
    const char* blocked = nullptr;
    const char* state = "waiting";
    size_t run = 0;
    bool matches(DWORD id, HWND w, RECT area, UINT scale) const {
        return id && w && !blocked && owner == id && window == w && dpi && dpi == scale && EqualRect(&rect, &area);
    }
};
// Independent of LastPresentTime. There need not be a DXGI update while a
// target disappears, a different PID takes its HWND, or an overlay is up.
// Keep only state changes and the bounds of each run of equal checks.
struct WindowTick {
    Time at, through;
    unsigned checks;
    const char* state;
    const char* reason;
    HWND window;
    RECT rect;
};
struct WindowTrace {
    HWND previous = nullptr;
    bool mainSeen = false;
    std::vector<WindowTick> events;
    void tick(const Witness& sample) {
        const bool visible = !sample.blocked && sample.window && sample.owner;
        if (visible) {
            previous = sample.window;
            if (!strcmp(sample.state, "main")) mainSeen = true;
        }
        if (!sample.owner || (!previous && !sample.blocked)) return;
        WindowTick event{sample.at, sample.at, 1, sample.state, sample.blocked ? sample.blocked : "",
                         visible ? sample.window : nullptr, visible ? sample.rect : RECT{}};
        if (!events.empty()) {
            auto& last = events.back();
            if (!strcmp(last.state, event.state) && !strcmp(last.reason, event.reason) &&
                last.window == event.window && EqualRect(&last.rect, &event.rect)) {
                last.through = sample.at; ++last.checks; return;
            }
        }
        need(events.size() < 8192, "window_event_limit");
        events.push_back(event);
    }
};
struct Frame {
    BodySurface body;
    Time begin = 0, acquired = 0, present = 0, previous = 0, inspected = 0, preAt = 0;
    const char* rejected = "";
    bool bracketed = false;
    unsigned seq = 0, accumulated = 0, dpi = 0, image = 0;
    bool masked = false, foreground = false, reused = false;
    HWND window = nullptr;
    RECT rect{};
    const char* state = "desktop";
    int paper = 0, night = 0;
};
struct Image { RECT rect; std::vector<unsigned char> pixels; };
struct Capture {
    Desktop desktop;
    // Published once via pid.store and kept open until the worker joins.
    HANDLE process = nullptr;
    uint64_t created = 0;
    Time identityAt = 0;
    std::atomic<DWORD> pid{0};
    bool boundTo(DWORD id) const {
        return id && process && WaitForSingleObject(process, 0) == WAIT_TIMEOUT &&
               GetProcessId(process) == id && created && creation(process) == created;
    }
    std::atomic<bool> stop{false}, ready{false}, failed{false};
    std::vector<Frame> frames;
    std::vector<Image> images;
    uint64_t bytes = 0;
    void discardUnverified(size_t keep) {
        while (images.size() > keep) {
            auto& pixels = images.back().pixels;
            SecureZeroMemory(pixels.data(), pixels.size());
            bytes -= pixels.size(); images.pop_back();
        }
    }
    WindowTrace trace;
    Time first = 0, last = 0, maxWait = 0, maxAcquireWait = 0, maxInspect = 0;
    std::atomic<Time> sampledThrough{0};
    int timeouts = 0, pointers = 0;
    std::string error;
    uint32_t errorCode = 0;
    void init() {
        Options o;
        if (!initialize_desktop(desktop, o, error, errorCode)) throw Stop{"desktop_init", 2};
        frames.reserve(2048);
    }
    void run() noexcept {
        try { acquire(); }
        catch (const Stop& e) { error = e.reason; failed = true; }
        catch (...) { error = "capture_exception"; failed = true; }
    }
    OverlayChecks overlay;
    bool native = false;
    Witness witness() {
        Witness v;
        v.owner = pid.load();
        if (!v.owner) return v;
        auto record = [&](const char* state, const char* reason = nullptr) {
            v.at = qpc(); v.state = state; v.blocked = reason;
            trace.tick(v); v.run = trace.events.size(); return v;
        };
        Windows list{v.owner};
        if (!boundTo(v.owner) || !list.refresh() || list.uncertain || !boundTo(v.owner))
            return record("unattributed", "window_identity_unavailable");
        // Once the main has taken over, never sample the retired hint again.
        v.window = list.main ? list.main : trace.mainSeen ? nullptr : list.hint;
        if (!v.window) {
            if (!trace.previous) return record("waiting");
            const HWND old = trace.previous;
            if (IsWindow(old) && (pidOf(old) != v.owner || visibility(old) != Visibility::hidden ||
                !isClass(old, trace.mainSeen ? L"Tauri Window" : L"InkstoneStartupFrame") || pidOf(old) != v.owner))
                return record("unattributed", "previous_window_unverified");
            if (!boundTo(v.owner)) return record("unattributed", "process_changed");
            return record("absent");
        }
        if (pidOf(v.window) != v.owner || !shown(v.window)) return record("unattributed", "window_changed");
        RECT area = client(v.window);
        if (!IntersectRect(&v.rect, &area, &desktop.screen) || width(v.rect) < 120 || height(v.rect) < 80 ||
            !InflateRect(&v.rect, -4, -4)) return record("unattributed", "crop_unavailable");
        v.dpi = GetDpiForWindow(v.window);
        if (!v.dpi) return record("unattributed", "dpi_unavailable");
        if (const auto why = obstruction(v.window, v.rect, &overlay)) return record("occluded", why);
        if (native && list.main) {
            v.body = richSurface(list.main, v.owner);
            if (!v.body.hwnd) return record("unattributed", "native_surface_unverified");
        }
        if (pidOf(v.window) != v.owner || !boundTo(v.owner) || !shown(v.window))
            return record("unattributed", "window_identity_changed");
        return record(list.main ? "main" : "hint");
    }
    void acquire() {
        Time previous = 0;
        Witness pre;
        while (!stop && frames.size() < 8192) {
            DXGI_OUTDUPL_FRAME_INFO info{};
            ComPtr<IDXGIResource> resource;
            Frame f;
            const Witness earlier = pre;
            pre = witness();
            f.begin = qpc();
            HRESULT hr = desktop.duplication->AcquireNextFrame(2, &info, resource.GetAddressOf());
            f.acquired = qpc();
            if (last) maxWait = std::max(maxWait, f.acquired - last);
            if (first) maxAcquireWait = std::max(maxAcquireWait, f.acquired - f.begin);
            last = f.acquired;
            // Include idle and pointer-only ticks. Window transitions remain
            // a separate timeline and cannot manufacture a DXGI timestamp.
            const auto after = witness();
            if (hr == DXGI_ERROR_WAIT_TIMEOUT) { ++timeouts; sampledThrough = last; continue; }
            if (FAILED(hr)) { errorCode = hr; throw Stop{"AcquireNextFrame", 2}; }
            bool baseline = !first;
            if (baseline) first = f.acquired;
            if (baseline || info.LastPresentTime.QuadPart) {
                f.seq = static_cast<unsigned>(frames.size() + 1);
                f.present = info.LastPresentTime.QuadPart;
                f.accumulated = info.AccumulatedFrames;
                f.masked = info.ProtectedContentMaskedOut != FALSE;
                f.previous = previous;
                previous = f.present;
                DWORD target = pid.load();
                f.foreground = target && pidOf(GetForegroundWindow()) == target;
                if (baseline) f.state = "baseline";
                else if (f.masked) f.state = "protected";
                else if (target && !boundTo(target)) f.state = "unattributed";
                else {
                    const auto saved = images.size();
                    inspect(f, target, resource, info, pre, earlier, after);
                    const char* post = f.image ? verifyCurrent(f, target) : nullptr;
                    if (f.image && (post || !f.preAt || f.preAt < identityAt || f.preAt > f.present ||
                        f.present > f.acquired || !pre.matches(target, f.window, f.rect, f.dpi))) {
                        discardUnverified(saved);
                        f.rejected = post ? post : "post_identity_or_crop_changed";
                        if (!post) f.state = "unattributed";
                        f.image = 0; f.reused = false; f.paper = 0; f.night = 0;
                    }
                    f.bracketed = f.image != 0;
                }
                f.inspected = qpc();
                maxInspect = std::max(maxInspect, f.inspected - f.acquired);
                frames.push_back(f);
            } else ++pointers; // LastPresentTime == 0 is not an image update.
            hr = desktop.duplication->ReleaseFrame();
            if (FAILED(hr)) { errorCode = hr; throw Stop{"ReleaseFrame", 2}; }
            sampledThrough = last;
            ready = true;
        }
        need(stop, "capture_record_limit");
    }
    bool unchanged(const RECT& screenRect, const DXGI_OUTDUPL_FRAME_INFO& info) {
        // Only skip GPU readback when DXGI positively reports all moves and
        // dirty rectangles outside the same, still unobscured client area.
        if (info.AccumulatedFrames != 1 || !info.TotalMetadataBufferSize || info.TotalMetadataBufferSize > 65536) return false;
        RECT roi = screenRect, hit{};
        OffsetRect(&roi, -desktop.screen.left, -desktop.screen.top);
        const auto capacity = info.TotalMetadataBufferSize;
        std::vector<DXGI_OUTDUPL_MOVE_RECT> moves(capacity / sizeof(DXGI_OUTDUPL_MOVE_RECT) + 1);
        std::vector<RECT> dirty(capacity / sizeof(RECT) + 1);
        UINT moveBytes = 0, dirtyBytes = 0;
        if (FAILED(desktop.duplication->GetFrameMoveRects(capacity, moves.data(), &moveBytes)) ||
            FAILED(desktop.duplication->GetFrameDirtyRects(capacity, dirty.data(), &dirtyBytes)) ||
            moveBytes + dirtyBytes != capacity || moveBytes % sizeof(moves[0]) || dirtyBytes % sizeof(RECT)) return false;
        for (UINT i = 0; i < moveBytes / sizeof(moves[0]); ++i)
            if (IntersectRect(&hit, &roi, &moves[i].DestinationRect)) return false;
        for (UINT i = 0; i < dirtyBytes / sizeof(RECT); ++i)
            if (IntersectRect(&hit, &roi, &dirty[i])) return false;
        return true;
    }
    // This is also the synthetic test boundary. No texture access or reuse
    // is possible until all checks identify the same live, clear surface.
    bool allowReadback(Frame& f, DWORD target, const Witness& pre, const Witness& earlier, const Witness& after) const {
        if (!target) { f.state = "unattributed"; f.rejected = "pid_not_yet_bound"; return false; }
        const Witness& before = pre.at <= f.present ? pre : earlier;
        for (auto step : {&before, &pre, &after}) if (step->blocked) {
            f.state = step->state; f.rejected = step->blocked; return false;
        }
        if (!after.window) {
            // Record a window observation, never a guess about desktop pixels.
            f.state = after.state;
            if (after.owner != target || (pre.window && strcmp(after.state, "absent"))) {
                f.state = "unattributed"; f.rejected = "window_state_unknown";
            }
            return false;
        }
        const bool main = !strcmp(after.state, "main");
        if ((!main && (trace.mainSeen || strcmp(after.state, "hint"))) || after.owner != target ||
            !after.run || before.run != after.run || pre.run != after.run ||
            !pre.matches(target, after.window, after.rect, after.dpi) || !before.matches(target, after.window, after.rect, after.dpi) ||
            strcmp(after.state, pre.state) || strcmp(after.state, before.state) ||
            !before.at || before.at < identityAt || before.at > f.present || f.present - before.at > hz / 30 ||
            f.present > f.acquired || after.at < f.acquired || pre.at > f.begin) {
            f.state = "unattributed"; f.rejected = "no_matching_pre_present_check"; return false;
        }
        if (native && main && (!before.body.same(pre.body) || !pre.body.same(after.body))) {
            f.state = "unattributed"; f.rejected = "native_surface_unverified"; return false;
        }
        f.window = after.window; f.rect = after.rect; f.dpi = after.dpi;
        f.state = after.state; f.preAt = before.at; f.body = after.body;
        return true;
    }
    const char* verifyCurrent(Frame& f, DWORD target) {
        const auto now = witness();
        if (!now.matches(target, f.window, f.rect, f.dpi) || strcmp(now.state, f.state) ||
            (native && !strcmp(f.state, "main") && !f.body.same(now.body))) {
            f.state = !strcmp(now.state, "occluded") ? "occluded" : "unattributed";
            f.rejected = now.blocked ? now.blocked : "readback_surface_changed";
            return f.rejected;
        }
        return nullptr;
    }
    void inspect(Frame& f, DWORD target, const ComPtr<IDXGIResource>& resource, const DXGI_OUTDUPL_FRAME_INFO& info,
                 const Witness& pre, const Witness& earlier, const Witness& after) {
        if (!allowReadback(f, target, pre, earlier, after)) return;
        const HWND w = f.window;
        const RECT r = f.rect;
        const bool main = !strcmp(f.state, "main");
        if (!frames.empty()) {
            const auto& prev = frames.back();
            if (prev.image && prev.window == w && prev.dpi == f.dpi && EqualRect(&prev.rect, &r) &&
                !strcmp(f.state, prev.state) && (!native || !main || f.body.same(prev.body)) && unchanged(r, info)) {
                if (verifyCurrent(f, target)) return;
                f.image = prev.image; f.state = prev.state; f.paper = prev.paper; f.night = prev.night;
                f.reused = true; return;
            }
        }
        ComPtr<ID3D11Texture2D> source;
        need(SUCCEEDED(resource.As(&source)), "desktop_texture");
        D3D11_BOX area{UINT(r.left - desktop.screen.left), UINT(r.top - desktop.screen.top), 0,
                       UINT(r.right - desktop.screen.left), UINT(r.bottom - desktop.screen.top), 1};
        auto& d = desktop;
        if (verifyCurrent(f, target)) return;
        d.context->CopySubresourceRegion(d.staging.Get(), 0, 0, 0, 0, source.Get(), 0, &area);
        if (verifyCurrent(f, target)) return;
        D3D11_MAPPED_SUBRESOURCE mapped{};
        need(SUCCEEDED(d.context->Map(d.staging.Get(), 0, D3D11_MAP_READ, 0, &mapped)), "map_desktop");
        struct Unmap {
            Desktop& d;
            ~Unmap() { d.context->Unmap(d.staging.Get(), 0); }
        } unmap{d};
        if (verifyCurrent(f, target)) return;
        auto row = [&](int y) { return static_cast<unsigned char*>(mapped.pData) + size_t(y - r.top) * mapped.RowPitch; };
        auto palette = [&](RECT region) {
            int p = 0, n = 0, samples = 0;
            for (int y = region.top; y < region.bottom; y += 9) {
                for (int x = region.left; x < region.right; x += 9) {
                    auto pixel = row(y) + 4 * (x - r.left);
                    p += pixel[2] == 253 && pixel[1] == 252 && pixel[0] == 249;
                    n += pixel[2] == 32 && pixel[1] == 36 && pixel[0] == 34;
                    ++samples;
                }
            }
            f.paper = 1000 * p / std::max(1, samples); f.night = 1000 * n / std::max(1, samples);
            return std::max(f.paper, f.night);
        };
        auto identical = [&](RECT area) {
            if (images.empty() || !EqualRect(&images.back().rect, &area)) return false;
            size_t stride = size_t(width(area)) * 4;
            for (int y = area.top; y < area.bottom; ++y)
                if (memcmp(images.back().pixels.data() + size_t(y - area.top) * stride,
                           row(y) + 4 * (area.left - r.left), stride)) return false;
            return true;
        };
        const int coverage = palette(r);
        if (verifyCurrent(f, target)) return;
        if (coverage < (main ? 370 : 770)) { f.state = "unpainted"; return; }
        // Deduplicate only against the immediately preceding verified frame
        // on this very HWND. Never read a retired hint's old rectangle.
        if (frames.empty() || !frames.back().image || frames.back().window != w ||
            frames.back().image != images.size() || !identical(r)) {
            if (verifyCurrent(f, target)) return;
            const size_t stride = size_t(width(r)) * 4;
            bytes += stride * height(r);
            need(bytes <= kPixelBudget, "capture_pixel_budget");
            Image image{r, std::vector<unsigned char>(stride * height(r))};
            for (int y = 0; y < height(r); ++y)
                memcpy(image.pixels.data() + y * stride, row(r.top + y), stride);
            images.push_back(std::move(image));
        }
        f.image = static_cast<unsigned>(images.size());
    }
#ifdef CONTINUITY_OBSERVE_ONLY
    // No image file, including scratch BMPs, on a shared desktop. Only the
    // green channel used by the analyzer goes to the parent's anonymous pipe,
    // after the metadata journal, and only after the document checks succeed.
    bool pipeSamples(HANDLE sink) const {
        if (GetFileType(sink) != FILE_TYPE_PIPE) return false;
        unsigned char green[64 * 1024];
        for (unsigned i = 0; i < images.size(); ++i) {
            const auto& image = images[i];
            const uint32_t header[]{i + 1, uint32_t(width(image.rect)), uint32_t(height(image.rect))};
            DWORD errorOut = 0;
            if (!write_all(sink, header, sizeof(header), errorOut)) return false;
            const size_t count = image.pixels.size() / 4;
            for (size_t start = 0; start < count; start += sizeof(green)) {
                const size_t len = std::min(count - start, sizeof(green));
                for (size_t n = 0; n < len; ++n) green[n] = image.pixels[(start + n) * 4 + 1];
                const bool ok = write_all(sink, green, len, errorOut);
                SecureZeroMemory(green, len);
                if (!ok) return false;
            }
        }
        return true;
    }
#endif
    void write(const std::wstring& out, bool verified) {
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
        if (verified) {
            for (unsigned i = 0; i < images.size(); ++i) {
                const auto& image = images[i]; DWORD io = 0;
                need(save_bmp(out, frame_name(i + 1), width(image.rect), height(image.rect), image.pixels, io), "bmp_write");
            }
        }
#endif
        std::ofstream stream(path_join(out, L"frames.jsonl").c_str(), std::ios::binary);
        for (const auto& f : frames) {
            stream << "{\"seq\":" << f.seq << ",\"present\":" << f.present << ",\"previous\":" << f.previous
                   << ",\"begin\":" << f.begin << ",\"acquired\":" << f.acquired << ",\"inspected\":" << f.inspected
                   << ",\"preAt\":" << f.preAt << ",\"bracketed\":" << f.bracketed << ",\"rejected\":\"" << f.rejected << "\""
                   << ",\"accumulated\":" << f.accumulated << ",\"masked\":" << f.masked << ",\"foreground\":" << f.foreground
                   << ",\"ownerPid\":" << (verified && f.image ? pid.load() : 0)
                   << ",\"ownerCreated\":\"" << (verified && f.image ? created : 0) << "\""
                   << ",\"state\":\"" << f.state << "\",\"hwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(f.window))
                   << "\",\"richHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(f.body.hwnd)) << "\",\"richRect\":" << box(f.body.rect)
                   << ",\"dpi\":" << f.dpi << ",\"rect\":" << box(f.rect) << ",\"paper\":" << f.paper
                   << ",\"night\":" << f.night << ",\"metadataReuse\":" << f.reused << ",\"image\":" << (verified ? f.image : 0) << "}\n";
        }
        stream.close(); need(bool(stream), "journal_write");
        if (trace.events.empty()) return;
        std::ofstream ticks(path_join(out, L"windows.jsonl").c_str(), std::ios::binary);
        for (const auto& t : trace.events) {
            ticks << "{\"at\":" << t.at << ",\"through\":" << t.through << ",\"checks\":" << t.checks
                  << ",\"state\":\"" << t.state << "\",\"reason\":\"" << t.reason << "\""
                  << ",\"ownerPid\":" << (verified ? pid.load() : 0) << ",\"ownerCreated\":\"" << (verified ? created : 0)
                  << "\",\"hwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(verified ? t.window : nullptr))
                  << "\",\"rect\":" << box(verified ? t.rect : RECT{}) << "}\n";
        }
        ticks.close(); need(bool(ticks), "window_journal_write");
    }
};

using Element = ComPtr<IUIAutomationElement>;
struct Automation {
    ComPtr<IUIAutomation> api;
    Element root;
    void init() {
        need(SUCCEEDED(CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER,
                                        IID_PPV_ARGS(api.GetAddressOf()))), "UIA_init");
    }
    Element named(const wchar_t* name) {
        Element result; ComPtr<IUIAutomationCondition> condition;
        VARIANT value{}; value.vt = VT_BSTR; value.bstrVal = SysAllocString(name);
        HRESULT hr = api->CreatePropertyCondition(UIA_NamePropertyId, value, condition.GetAddressOf());
        VariantClear(&value);
        if (SUCCEEDED(hr)) root->FindFirst(TreeScope_Descendants, condition.Get(), result.GetAddressOf());
        return result;
    }
    bool same(const Element& e, const Element& other) {
        BOOL equal = FALSE;
        return e && other && SUCCEEDED(api->CompareElements(e.Get(), other.Get(), &equal)) && equal;
    }
    bool focused(const Element& e) {
        BOOL focus = FALSE, enabled = FALSE;
        Element current;
        return e && SUCCEEDED(e->get_CurrentHasKeyboardFocus(&focus)) && focus &&
               SUCCEEDED(e->get_CurrentIsEnabled(&enabled)) && enabled &&
               SUCCEEDED(api->GetFocusedElement(current.GetAddressOf())) && same(e, current);
    }
    template<class T> ComPtr<T> pattern(const Element& e, PATTERNID id) {
        ComPtr<T> p;
        if (e) e->GetCurrentPatternAs(id, IID_PPV_ARGS(p.GetAddressOf()));
        return p;
    }
    bool writable(const Element& e) {
        auto value = pattern<IUIAutomationValuePattern>(e, UIA_ValuePatternId);
        BOOL readOnly = TRUE; bool known = false;
        if (value && SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly))) {
            if (readOnly) return false;
            known = true;
        }
        auto text = pattern<IUIAutomationTextPattern>(e, UIA_TextPatternId);
        ComPtr<IUIAutomationTextRange> range;
        if (text && SUCCEEDED(text->get_DocumentRange(range.GetAddressOf())) && range) {
            VARIANT attr{};
            if (SUCCEEDED(range->GetAttributeValue(UIA_IsReadOnlyAttributeId, &attr)) && attr.vt == VT_BOOL) {
                known = true; readOnly = attr.boolVal != VARIANT_FALSE;
            }
            VariantClear(&attr);
        }
        return known && !readOnly;
    }
    std::wstring read(const Element& e) {
        auto value = pattern<IUIAutomationValuePattern>(e, UIA_ValuePatternId);
        BSTR data = nullptr;
        if (value) value->get_CurrentValue(&data);
        std::wstring result;
        const auto length = SysStringLen(data);
        if (length && length <= 12582912) result.assign(data, length);
        SysFreeString(data);
        // Chromium can cap ValuePattern at 10,000 UTF-16 units. Only use a
        // longer range from this editor if it agrees with the entire prefix.
        // checkPage still verifies the full page against the fixture.
        if (!length || length == 10000) {
            auto text = pattern<IUIAutomationTextPattern>(e, UIA_TextPatternId);
            ComPtr<IUIAutomationTextRange> range;
            BSTR full = nullptr;
            if (text && SUCCEEDED(text->get_DocumentRange(range.GetAddressOf())) && range &&
                SUCCEEDED(range->GetText(12582913, &full))) {
                const auto total = SysStringLen(full);
                if (total > length && total <= 12582912 && (!length || !wmemcmp(full, result.data(), length)))
                    result.assign(full, total);
            }
            SysFreeString(full);
        }
        return result;
    }
};

// The ASCII fixture uses one byte per source UTF-16 code unit. The verified
// history slice can survive the handoff to PagedTextEditor. It may exceed
// PAGE, or be shorter only if the whole remaining suffix ends at EOF.
constexpr bool completePage(size_t length, size_t offset, size_t count) {
    return offset < length && count <= length - offset && count >= std::min<size_t>(60000, length - offset);
}
static_assert(completePage(10485760, 10476032, 9728));
static_assert(!completePage(10485760, 10476032, 9727));
static_assert(!completePage(10485760, 10476032, 9729));
static_assert(!completePage(10485760, 10485761, 60000));
static_assert(!completePage(10485760, 0, 59999));
static_assert(completePage(10485760, 0, 65536));

#ifdef CONTINUITY_OBSERVE_ONLY
constexpr char mode[] = "observe-only";
constexpr wchar_t modeFlag[] = L"--observe-only";
#else
constexpr char mode[] = "exclusive-desktop";
constexpr wchar_t modeFlag[] = L"--exclusive-desktop";
#endif
struct Round {
    std::wstring exe, file, pipe, role, out, expected, original;
    bool comparing() const { return role == L"compare-web" || role == L"compare-native"; }
    Time tauriAt = 0, containerAt = 0, controllerWindowAt = 0, richAt = 0, controlTextAt = 0, readOnlyAt = 0;
    HWND tauri = nullptr, container = nullptr, controllerChild = nullptr;
    DWORD controllerPid = 0;
    uint64_t controllerCreated = 0;
    BodySurface rich;
    bool richVerified = false, nativeUnlocked = false;
    // Window observations are upper bounds, never COM creation timestamps.
    void observeStructure(HWND parent) {
        if (!parent || !exact() || pidOf(parent) != pid || !isClass(parent, L"Tauri Window")) return;
        if (!tauriAt) { tauri = parent; tauriAt = qpc(); }
        need(tauri == parent, "tauri_parent_changed");
        const auto child = FindWindowExW(parent, nullptr, L"WRY_WEBVIEW", nullptr);
        if (!child || pidOf(child) != pid || GetParent(child) != parent) return;
        if (!containerAt) { container = child; containerAt = qpc(); }
        need(container == child, "wry_container_changed");
        if (!controllerWindowAt) {
            // A Wry container can exist before WebView2 has attached. Look
            // for an actual Chromium child, never another process by name alone.
            EnumChildWindows(child, [](HWND window, LPARAM param) -> BOOL {
                auto& r = *reinterpret_cast<Round*>(param);
                if (!isClass(window, L"Chrome_WidgetWin_0") && !isClass(window, L"Chrome_WidgetWin_1") &&
                    !isClass(window, L"Chrome_RenderWidgetHostHWND")) return TRUE;
                const DWORD owner = pidOf(window);
                if (!owner || !IsChild(r.container, window) || GetAncestor(window, GA_ROOT) != r.tauri) return TRUE;
                Handle held{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, owner)};
                if (!held.h || (owner != r.pid && !r.browserProcess(owner))) return TRUE;
                const auto createdAt = creation(held.h);
                if (createdAt >= r.created && pidOf(window) == owner && r.exact() && pidOf(r.container) == r.pid &&
                    GetParent(r.container) == r.tauri && IsChild(r.container, window) && WaitForSingleObject(held.h, 0) == WAIT_TIMEOUT) {
                    r.controllerChild = window; r.controllerPid = owner; r.controllerCreated = createdAt;
                    r.controllerWindowAt = qpc(); return FALSE;
                }
                return TRUE;
            }, reinterpret_cast<LPARAM>(this));
        }
    }
    Time stableChecked = 0, firstMain = 0, profileAt = 0, titleAt = 0, foregroundAt = 0, editorAt = 0, focusedAt = 0;
    int pageOffset = -1, pageLength = 0, insertionOffset = -1;
    bool pageChecked = false, echoExact = false, undoExact = false;
    DWORD pid = 0;
    uint64_t created = 0, earliest = 0, latest = 0;
    Handle process;
    HWND main = nullptr;
    RECT editorRect{}, railRect{};
    Time stableStart = 0, stableEnd = 0;
    int stableFlushes = 0;
    HWND keyFocus = nullptr;
    DWORD keyThread = 0, keyPid = 0;
    uint64_t focusCreated = 0;
    Handle focusProcess;
    bool identified = false, profile = false, fixture = false, title = false, forced = false, hadForeground = false;
    bool normal = false;
    DWORD exitCode = STILL_ACTIVE;
    int insertion = -1, editorLength = 0;
    Time launch = 0, returned = 0, bound = 0, writable = 0, send = 0, sent = 0, echo = 0,
         undo = 0, undoSent = 0, restored = 0, finish = 0, close = 0, exited = 0, navigation = 0;
    Capture capture;
    Automation uia;
    std::thread worker;
#ifdef CONTINUITY_OBSERVE_ONLY
    // UI Automation or a driver can outlive the normal measurement timeout.
    // A separate wait must still be able to request a normal close before
    // the parent stops a stuck recorder. No global search or forced exit.
    std::thread closeWatch;
    std::atomic<HWND> profileWindow{nullptr};
    std::atomic<bool> watchDone{false}, closeClaimed{false}, watchExpired{false};
    Time guardAt = 0;
    void watchClose() noexcept {
        try {
            while (!watchDone && !closeClaimed && qpc() < guardAt) {
                if (WaitForSingleObject(process.h, 50) != WAIT_TIMEOUT) return;
            }
            if (watchDone || closeClaimed || !exact()) return;
            watchExpired = true;
            capture.stop = true;
            const auto until = deadline(5000);
            bool posted = false;
            while (!watchDone && !closeClaimed && exact() && qpc() < until) {
                // Published only after verification of the profile pipe PID,
                // main HWND, EXE, launch handle and creation time. Never trust
                // a replacement HWND or use a title alone to infer ownership.
                const HWND known = profileWindow.load();
                if (known && pidOf(known) == pid && isClass(known, L"Tauri Window") && correctTitle(known) &&
                    exact() && pidOf(known) == pid && isClass(known, L"Tauri Window") && !closeClaimed.exchange(true)) {
                    posted = PostMessageW(known, WM_CLOSE, 0, 0) != FALSE;
                    break;
                }
                WaitForSingleObject(process.h, 50);
            }
            const bool exitedNormally = posted && WaitForSingleObject(process.h, 6000) == WAIT_OBJECT_0;
            DWORD result = STILL_ACTIVE;
            const bool clean = exitedNormally && GetExitCodeProcess(process.h, &result) && result == 0;
            std::ofstream log(path_join(out, L"close-watch.json").c_str(), std::ios::binary);
            log << "{\"expired\":true,\"posted\":" << posted << ",\"normal\":" << clean << "}\n";
        } catch (...) { watchExpired = true; }
    }
#endif
    bool alive() const { return process.h && WaitForSingleObject(process.h, 0) == WAIT_TIMEOUT; }
    bool exact() const {
        wchar_t name[32768]{}; DWORD length = ARRAYSIZE(name);
        return pid && alive() && GetProcessId(process.h) == pid && created && creation(process.h) == created &&
               QueryFullProcessImageNameW(process.h, 0, name, &length) && !_wcsicmp(name, exe.c_str());
    }
    bool owns() const { return identified && profile && exact() && main && pidOf(main) == pid && isClass(main, L"Tauri Window"); }
    bool active() const { return owns() && shown(main) && GetForegroundWindow() == main; }
    bool seed() const { return role == L"seed-middle" || role == L"seed-tail"; }
    void launchShell() {
        Handle snapshot{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
        PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
        std::set<DWORD> before;
        need(Process32FirstW(snapshot.h, &entry) != FALSE, "pid_snapshot");
        do { before.insert(entry.th32ProcessID); } while (Process32NextW(snapshot.h, &entry));
        std::wstring params = L"\"" + file + L"\"";
        auto directory = file.substr(0, file.find_last_of(L"\\"));
        SHELLEXECUTEINFOW shell{}; shell.cbSize = sizeof(shell);
        shell.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
        shell.lpFile = exe.c_str(); shell.lpVerb = L"open"; shell.lpDirectory = directory.c_str();
        shell.lpParameters = role == L"reopen" ? nullptr : params.c_str(); shell.nShow = SW_SHOWNORMAL;
        FILETIME beforeCall{}; GetSystemTimeAsFileTime(&beforeCall);
        earliest = ticks(beforeCall); launch = qpc();
        BOOL started = ShellExecuteExW(&shell);
        returned = qpc(); latest = clockTime(); process.h = shell.hProcess;
        need(started && process.h, "shell_handle");
        pid = GetProcessId(process.h); created = creation(process.h);
        need(!before.count(pid) && created >= earliest && created <= latest && exact(), "process_identity");
        identified = true; capture.process = process.h; capture.created = created;
        capture.identityAt = bound = qpc(); capture.pid.store(pid);
    }
    bool pipeOwner() {
        // The app names its single-instance pipe with SHA-256(lowercase(profile)).
        // Inspect only the server PID. No activation request is sent.
        Handle h{CreateFileW(pipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                             SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr)};
        ULONG owner = 0;
        return h.h != INVALID_HANDLE_VALUE && GetNamedPipeServerProcessId(h.h, &owner) && owner == pid;
    }
    bool correctTitle(HWND window) const {
        wchar_t name[1024]{};
        return GetWindowTextW(window, name, ARRAYSIZE(name)) && wcsstr(name, file.c_str() + file.find_last_of(L"\\") + 1);
    }
    bool correctTitle() const { return correctTitle(main); }
    Element editor() {
        for (auto name : {L"纯文本编辑器", L"文稿编辑器", L"Markdown 源码", L"Plain text editor", L"Document editor", L"Markdown source"}) {
            Element e = uia.named(name);
            if (e) return e;
        }
        return {};
    }
    void poll() {
        need(alive(), "unexpected_exit", 1);
        need(!capture.failed, "capture_lost");
        WaitForSingleObject(process.h, 10);
    }
    // A controller HWND or a focused WebView child must descend from this
    // exact launch, not just be parented to an equally named window.
    bool browserProcess(DWORD origin, bool retainFocus = false) {
        Handle snapshot{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
        DWORD child = origin;
        Handle first;
        uint64_t youngest = clockTime();
        for (int depth = 0; depth < 6; ++depth) {
            PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
            if (!Process32FirstW(snapshot.h, &entry)) return false;
            while (entry.th32ProcessID != child) if (!Process32NextW(snapshot.h, &entry)) return false;
            if (_wcsicmp(entry.szExeFile, L"msedgewebview2.exe")) return false;
            Handle h{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, child)};
            if (!h.h || WaitForSingleObject(h.h, 0) != WAIT_TIMEOUT) return false;
            const auto born = creation(h.h);
            if (!born || born < created || born > youngest) return false;
            youngest = born;
            if (!depth) { first.h = h.h; h.h = nullptr; }
            child = entry.th32ParentProcessID;
            if (child == pid) {
                if (!exact() || WaitForSingleObject(first.h, 0) != WAIT_TIMEOUT) return false;
                if (retainFocus) { focusCreated = creation(first.h); focusProcess.h = first.h; first.h = nullptr; }
                return true;
            }
        }
        return false;
    }
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
    bool focusOwner() {
        if (keyPid == pid) { focusCreated = created; return exact(); }
        if (focusProcess.h) return WaitForSingleObject(focusProcess.h, 0) == WAIT_TIMEOUT &&
            creation(focusProcess.h) == focusCreated && GetProcessId(focusProcess.h) == keyPid;
        return browserProcess(keyPid, true);
    }
    bool sameFocus() const {
        GUITHREADINFO info{sizeof(GUITHREADINFO)};
        DWORD owner = 0;
        return GetGUIThreadInfo(0, &info) && info.hwndActive == main && info.hwndFocus == keyFocus &&
            GetWindowThreadProcessId(keyFocus, &owner) == keyThread && owner == keyPid &&
            GetAncestor(keyFocus, GA_ROOT) == main && !(info.flags & (GUI_INMENUMODE | GUI_INMOVESIZE | GUI_POPUPMENUMODE)) &&
            GetForegroundWindow() == main && pidOf(main) == pid;
    }
    bool gate(const Element& e) {
        if (!fixture || !active() || !correctTitle() || !uia.focused(e) || !uia.writable(e)) return false;
        if (!keyFocus) {
            GUITHREADINFO info{sizeof(GUITHREADINFO)};
            if (!GetGUIThreadInfo(0, &info) || info.hwndActive != main || !info.hwndFocus ||
                GetAncestor(info.hwndFocus, GA_ROOT) != main) return false;
            keyFocus = info.hwndFocus;
            keyThread = GetWindowThreadProcessId(keyFocus, &keyPid);
        }
        if (!keyThread || !keyPid || !focusOwner() || !sameFocus() || !uia.focused(e)) return false;
        for (int key : {VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON})
            if (GetAsyncKeyState(key) & 0x8000) return false;
        return active() && clear(main, editorRect) && GetForegroundWindow() == main;
    }
    void inject(const Element& e, bool reverse, const std::wstring& expectedValue) {
        INPUT input[4]{};
        UINT count = reverse ? 4 : 2;
        for (UINT i = 0; i < count; ++i) {
            input[i].type = INPUT_KEYBOARD;
            auto& key = input[i].ki;
            if (reverse) key.wVk = i == 0 || i == 3 ? VK_CONTROL : 'Z';
            else { key.wScan = 'Q'; key.dwFlags = KEYEVENTF_UNICODE; }
            if (i >= count / 2) key.dwFlags |= KEYEVENTF_KEYUP;
        }
        need(active() && uia.focused(e), "foreground_or_focus_gate");
        need(uia.read(e) == expectedValue, "editor_changed_before_input", 1);
        need(gate(e), "foreground_or_focus_gate");
        // SendInput routes to the foreground. Recheck the exact focus HWND
        // immediately around one batch. Do not send any fallback keys.
        Time& before = reverse ? undo : send;
        Time& after = reverse ? undoSent : sent;
        need(sameFocus(), "foreground_changed");
        before = qpc(); UINT n = SendInput(count, input, sizeof(INPUT)); after = qpc();
        need(n == count, "input_rejected_or_partial");
        need(sameFocus() && active() && focusOwner() && uia.focused(e), "focus_lost_after_input", 1);
    }
    void sync() {
        need(SUCCEEDED(DwmFlush()) && SUCCEEDED(DwmFlush()), "dwm_sync");
        need(!capture.failed, "capture_lost");
    }
    void typeAndUndo(const Element& e, const std::wstring& before) {
        inject(e, false, before);
        Time until = deadline(2500);
        std::wstring after;
        do {
            after = uia.read(e);
            if (!after.empty() && after != before) break;
            poll();
        } while (qpc() < until);
        echo = qpc();
        auto changed = after.find(L'Q');
        need(after.size() == before.size() + 1 && changed != std::wstring::npos &&
             std::wstring(after).erase(changed, 1) == before, "echo_not_exactly_once", 1);
        insertion = static_cast<int>(changed); echoExact = true;
        sync();
        need(uia.read(e) == after, "echo_did_not_persist", 1);
        inject(e, true, after);
        until = deadline(2500);
        do {
            if (uia.read(e) == before) { restored = qpc(); break; }
            poll();
        } while (qpc() < until);
        need(restored && uia.focused(e), "undo_or_focus_failed", 1);
        sync();
        need(uia.read(e) == before, "undo_did_not_persist", 1);
        undoExact = true;
    }
#endif
    // Verify the whole UIA page after sampling. UIA may use CRLF, while the
    // source fixture and editor coordinates use LF. Never serialize UIA text.
    void checkPage() {
        pageChecked = false;
        need(file.size() >= 4, "bad_fixture_extension");
        const bool markdown = !_wcsicmp(file.c_str() + file.size() - 3, L".md");
        need(markdown || !_wcsicmp(file.c_str() + file.size() - 4, L".txt"), "bad_fixture_extension");
        std::ifstream input(file.c_str(), std::ios::binary | std::ios::ate);
        auto length = static_cast<int64_t>(input.tellg());
        need(length > 0 && length <= 10485760, "fixture_unavailable");
        std::string data(size_t(length), '\0');
        input.seekg(0); input.read(data.data(), length);
        need(input.good(), "fixture_read");
        if (comparing()) {
            need(!markdown && data.size() == 10485760 && data.compare(0, 3, "\xef\xbb\xbf") == 0, "comparison_bom_fixture");
            data.erase(0, 3); // Page offsets count decoded characters, not BOM bytes.
        }
        std::string marker, text;
        for (wchar_t c : expected) { need(c < 128, "bad_marker"); marker.push_back(static_cast<char>(c)); }
        for (size_t i = 0; i < original.size(); ++i) {
            if (static_cast<int>(i) == insertion) insertionOffset = static_cast<int>(text.size());
            wchar_t c = original[i];
            need(c < 128, "non_fixture_text", 1);
            if (c == '\r') {
                c = '\n'; if (i + 1 < original.size() && original[i + 1] == '\n') ++i;
            }
            text.push_back(char(c));
        }
        if (markdown) {
            // The rich editor exposes only the code block, whereas source
            // mode exposes the literal fenced Markdown. Verify every line.
            need(data.size() > 8 && data.substr(0, 4) == "```\n" && data.substr(data.size() - 4) == "```\n", "bad_markdown_fixture");
            const auto code = data.substr(4, data.size() - 8);
            while (!text.empty() && text.back() == '\n') text.pop_back();
            need(text == code.substr(0, code.size() - 1) || text == data.substr(0, data.size() - 1), "editor_data_mismatch", 1);
            pageChecked = true;
            return;
        }
        const auto where = data.find(marker), within = text.find(marker);
        need(where != std::string::npos && within != std::string::npos && where >= within, "fixture_position_mismatch", 1);
        pageOffset = static_cast<int>(where - within); pageLength = static_cast<int>(text.size());
        if (insertion == editorLength) insertionOffset = pageLength;
        if (insertionOffset >= 0) insertionOffset += pageOffset;
        need(pageOffset >= 0 && size_t(pageOffset) < data.size() && text.size() <= data.size() - size_t(pageOffset),
             "fixture_page_bounds", 1);
        need(data.compare(size_t(pageOffset), text.size(), text) == 0, "editor_data_mismatch", 1);
        need(completePage(data.size(), size_t(pageOffset), text.size()), "UIA_page_truncated");
        if (comparing()) need(pageOffset == 0, "wrong_editor_page", 1);
        if (capture.native) need(text.size() == 65536 - 3, "rich_page_length_unverified");
        pageChecked = true;
    }
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
    bool activate(const Element& e) {
        if (!e) return false;
        auto action = uia.pattern<IUIAutomationInvokePattern>(e, UIA_InvokePatternId);
        auto tab = uia.pattern<IUIAutomationSelectionItemPattern>(e, UIA_SelectionItemPatternId);
        need(active() && fixture && correctTitle(), "navigation_gate");
        return (tab && SUCCEEDED(tab->Select())) || (action && SUCCEEDED(action->Invoke()));
    }
    void navigate() {
        bool middle = role == L"seed-middle";
        const wchar_t* name = middle ? L"INKSTONE MIDDLE" : L"末尾";
        if (middle && !uia.named(name)) activate(uia.named(L"大纲"));
        Time until = deadline(4500);
        while (qpc() < until) {
            auto button = uia.named(name);
            const auto requested = qpc();
            if (activate(button)) { navigation = requested; break; }
            poll();
        }
        need(navigation != 0, "history_navigation_unavailable");
        const wchar_t* target = middle ? L"INKSTONE MIDDLE" : L"Inkstone 163839";
        while (qpc() < until) {
            auto current = editor();
            if (current && uia.read(current).find(target) != std::wstring::npos) {
                need(SUCCEEDED(current->get_CurrentBoundingRectangle(&editorRect)), "history_geometry");
                sync(); return;
            }
            poll();
        }
        throw Stop{"history_navigation_timeout", 1};
    }
#endif
#ifdef CONTINUITY_OBSERVE_ONLY
    // Only read-only queries. WM_GETTEXT is marshalled by the OS. The two
    // Rich Edit messages carry no pointers and have no editing side effects.
    bool queryRich(UINT message, DWORD_PTR& value, std::wstring* text = nullptr) const {
        if (!owns() || !rich.same(richSurface(main, pid))) return false;
        const bool ok = SendMessageTimeoutW(rich.hwnd, message, text ? text->size() : 0,
            text ? reinterpret_cast<LPARAM>(text->data()) : 0,
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT, 300, &value) != 0;
        return ok && owns() && rich.same(richSurface(main, pid));
    }
    bool readRich(std::wstring& text) const {
        text.resize(2 * 65536 + 2); // allow CRLF expansion
        DWORD_PTR count = 0;
        if (!queryRich(WM_GETTEXT, count, &text) || !count || count + 1 >= text.size()) return false;
        text.resize(count);
        return true;
    }
    bool richFocus() const {
        GUITHREADINFO info{sizeof(GUITHREADINFO)};
        return active() && GetGUIThreadInfo(0, &info) && info.hwndActive == main &&
            info.hwndFocus == rich.hwnd && IsWindowEnabled(rich.hwnd) && rich.same(richSurface(main, pid));
    }
    bool unlocked() {
        DWORD_PTR options = 0;
        if (!queryRich(EM_GETOPTIONS, options)) return false;
        if (options & ECO_READONLY) {
            if (!readOnlyAt) readOnlyAt = qpc();
            return false;
        }
        const auto style = GetWindowLongPtrW(rich.hwnd, GWL_STYLE);
        return (style & WS_CHILD) && !(style & ES_READONLY) && IsWindowEnabled(rich.hwnd);
    }
    bool observeRich() {
        const auto body = richSurface(main, pid);
        if (!body.hwnd) {
            // A confirmed accessible Web editor with our marker is evidence of
            // fallback. Lack of a usable HWND on its own may be occlusion.
            if (!richAt && title && containerAt && active() && clear(main, client(main))) {
                if (!uia.root) uia.api->ElementFromHandle(main, uia.root.ReleaseAndGetAddressOf());
                if (uia.root) {
                    auto web = editor();
                    if (web && uia.read(web).find(expected) != std::wstring::npos && owns())
                        throw Stop{"native_fell_back_to_web", 1};
                }
            }
            return false;
        }
        if (!richAt) { richAt = editorAt = qpc(); rich = body; editorRect = rich.rect; }
        need(body.hwnd == rich.hwnd, "rich_editor_replaced", 1);
        rich = body; editorRect = body.rect; // compare movement on the desktop in absolute coordinates
        if (!richVerified) {
            DWORD_PTR format = 0;
            if (!queryRich(EM_GETTEXTMODE, format) || !(format & TM_PLAINTEXT)) return false;
            std::wstring text;
            if (!readRich(text)) return false;
            need(text.find(expected) != std::wstring::npos && text.find(L"MMMM   ") != std::wstring::npos,
                 "wrong_editor_page", 1);
            controlTextAt = qpc(); fixture = true; editorLength = static_cast<int>(text.size());
            original = std::move(text); richVerified = true;
        }
        if (richFocus() && !focusedAt) focusedAt = qpc();
        if (!unlocked() || !richFocus()) return false;
        const Time when = qpc();
        std::wstring current;
        if (!readRich(current)) return false;
        need(current == original, "rich_page_changed_on_unlock", 1);
        if (!unlocked() || !richFocus()) return false;
        if (!focusedAt) focusedAt = when;
        nativeUnlocked = true; writable = when;
        return true;
    }
#endif
    void stableWindow() {
        // Keep recording after the hint has been dismissed, without delaying
        // the user's first key. No extra event is synthesized for idle vsyncs.
        const auto limit = deadline(1800);
        while (qpc() < limit) {
            Windows w{pid}; w.refresh();
            need(w.main == main && owns(), "main_lost_during_stability", 1);
            if (!w.hint) { stableStart = qpc(); break; }
            poll();
        }
        need(stableStart != 0, "hint_not_dismissed", 1);
        if (comparing()) observeStructure(main);
        if (!uia.root) uia.api->ElementFromHandle(main, uia.root.ReleaseAndGetAddressOf());
        need(uia.root.Get() != nullptr, "UIA_main");
        auto rail = uia.named(L"滚动文稿");
        if (!rail) rail = uia.named(L"Scroll document");
        if (rail) rail->get_CurrentBoundingRectangle(&railRect);
        do {
            need(SUCCEEDED(DwmFlush()), "dwm_stability_sync");
            ++stableFlushes;
            need(alive(), "unexpected_exit", 1);
            need(!capture.failed, "capture_lost");
            need(active(), "foreground_lost_during_stability");
        } while (qpc() < limit && (stableFlushes < 6 || qpc() - stableStart < hz * 650 / 1000));
        stableEnd = qpc();
        while (qpc() < limit && capture.sampledThrough < stableEnd) poll();
        need(stableFlushes >= 6 && stableEnd - stableStart >= hz * 650 / 1000 && capture.sampledThrough >= stableEnd,
             "stability_coverage_incomplete");
        Windows finalWindows{pid}; finalWindows.refresh();
        need(finalWindows.main == main && !finalWindows.hint, "unstable_window_handoff", 1);
#ifdef CONTINUITY_OBSERVE_ONLY
        if (capture.native) {
            observeStructure(main);
            need(active() && richVerified && clear(main, editorRect), "stable_window_not_attributable");
            need(richFocus() && unlocked(), "editor_no_longer_ready", 1);
            std::wstring current;
            need(readRich(current), "stable_editor_read_unavailable");
            need(current == original, "stable_page_changed", 1);
            need(richFocus() && clear(main, editorRect), "stable_window_not_attributable");
            if (correctTitle() && !titleAt) { title = true; titleAt = qpc(); }
            stableChecked = qpc(); return;
        }
        need(active() && correctTitle() && clear(main, editorRect), "stable_window_not_attributable");
        auto current = editor();
        need(current && uia.focused(current) && uia.writable(current), "editor_no_longer_ready", 1);
        const auto finalText = uia.read(current);
        need(!finalText.empty(), "stable_editor_read_unavailable");
        need(finalText == original, "stable_page_changed", 1);
        need(active() && correctTitle() && clear(main, editorRect), "stable_window_not_attributable");
#else
        if (!seed()) {
            auto current = editor();
            need(current && sameFocus() && uia.focused(current), "focus_lost_after_input", 1);
            need(uia.read(current) == original, "undo_late_change", 1);
        }
#endif
        stableChecked = qpc();
    }
    void measure() {
#ifdef CONTINUITY_OBSERVE_ONLY
        guardAt = deadline(25000);
#endif
        capture.init();
        need(SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)), "COM_init");
        uia.init();
        worker = std::thread([this] { capture.run(); });
        Time until = deadline(4000);
        while (!capture.ready && !capture.failed && qpc() < until) Sleep(1);
        need(capture.ready && !capture.failed, "no_initial_desktop");
        launchShell();
#ifdef CONTINUITY_OBSERVE_ONLY
        closeWatch = std::thread([this] { watchClose(); });
#endif
        until = deadline(9000);
        bool editorSeen = false, contentSeen = false;
        while (qpc() < until) {
            poll();
            if (comparing() && !controllerWindowAt) {
                Windows list{pid};
                if (list.refresh()) observeStructure(list.parent);
            }
            if (!main) {
                Windows w{pid}; w.refresh(); main = w.main;
                if (!main) continue;
                firstMain = qpc();
            }
            if (!profile && pipeOwner()) { profile = true; profileAt = qpc(); }
            if (!profile || !owns()) continue;
#ifdef CONTINUITY_OBSERVE_ONLY
            profileWindow.store(main);
#endif
            title = correctTitle();
            if (title && !titleAt) titleAt = qpc();
#ifdef CONTINUITY_OBSERVE_ONLY
            if (capture.native) {
                if (active()) { hadForeground = true; if (!foregroundAt) foregroundAt = qpc(); }
                if (observeRich()) { stableWindow(); return; }
                continue;
            }
            if (comparing()) need(!richSurface(main, pid).hwnd, "web_unexpected_rich_edit", 1);
#endif
            if (!title || !active()) continue;
            if (!foregroundAt) foregroundAt = qpc();
            hadForeground = true;
            if (!uia.root) uia.api->ElementFromHandle(main, uia.root.ReleaseAndGetAddressOf());
            if (!uia.root) continue;
            auto e = editor();
            if (!e) continue;
            editorSeen = true;
            if (!editorAt) editorAt = qpc();
            if (!uia.focused(e)) continue;
            if (!focusedAt) focusedAt = qpc();
            if (!uia.writable(e)) continue;
            const Time observedWritable = qpc();
            auto text = uia.read(e);
            if (text.empty()) continue;
            contentSeen = true;
            if (text.find(L"Inkstone ") == std::wstring::npos || text.find(L"MMMM   ") == std::wstring::npos) continue;
            writable = observedWritable; controlTextAt = qpc();
            fixture = true; editorLength = static_cast<int>(text.size()); original = std::move(text);
            need(SUCCEEDED(e->get_CurrentBoundingRectangle(&editorRect)) && width(editorRect) > 100 && height(editorRect) > 40, "editor_geometry");
            // Preserve visual evidence of a readable, but wrong, synthetic
            // page without ever sending a key to that page.
            need(original.find(expected) != std::wstring::npos, "wrong_editor_page", 1);
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
            if (seed()) navigate(); else typeAndUndo(e, original);
#endif
            stableWindow();
            return;
        }
        need(main != nullptr, "main_window_timeout", 1);
        need(profile, "unverified_profile");
        if (capture.native) {
            need(richVerified, richAt ? "rich_control_text_unverified" : "rich_control_unverified");
            need(hadForeground && active(), "natural_foreground_unavailable");
            need(focusedAt != 0, "rich_focus_unverified");
            throw Stop{"editor_not_naturally_writable", 1};
        }
        need(title, "fixture_title_missing");
        need(hadForeground && active(), "natural_foreground_unavailable");
        need(editorSeen, "no_accessible_editor");
        if (contentSeen) throw Stop{"wrong_editor_page", 1};
        throw Stop{"editor_not_naturally_writable", 1};
    }
    void requestClose(HWND own) {
        if (!identified || !exact() || pidOf(own) != pid || !isClass(own, L"Tauri Window") ||
            (!profile && !pipeOwner()) || !exact() || pidOf(own) != pid) return;
        if (!correctTitle(own)) {
#ifdef CONTINUITY_OBSERVE_ONLY
            // During WebView creation there may be no filename caption yet.
            // Close only a reverified native control on the exact owned HWND.
            if (!capture.native || !richVerified || own != main || !profile) return;
            std::wstring current;
            try {
                if (!pageChecked) checkPage();
                if (!readRich(current) || current != original) return;
            } catch (...) { return; }
#else
            return;
#endif
        }
        if (!exact() || pidOf(own) != pid || !isClass(own, L"Tauri Window")) return;
#ifdef CONTINUITY_OBSERVE_ONLY
        if (closeClaimed.exchange(true)) return;
#endif
        close = qpc();
        if (PostMessageW(own, WM_CLOSE, 0, 0) && WaitForSingleObject(process.h, 8000) == WAIT_OBJECT_0)
            normal = GetExitCodeProcess(process.h, &exitCode) && exitCode == 0;
    }
    void cleanup() {
        finish = qpc();
        capture.stop = true;
        if (worker.joinable()) worker.join();
#ifdef CONTINUITY_OBSERVE_ONLY
        // A slow launch can still be inside WebView creation at the existing
        // measurement timeout. Only wait for safe normal close here. Never
        // promote a timeout or use a late HWND/title as measurement evidence.
        if (identified && exact() && (!main || !profile || !title)) {
            const auto until = deadline(10000);
            while (exact() && qpc() < until) {
                Windows w{pid};
                if (w.refresh() && w.main && (!main || w.main == main)) {
                    requestClose(w.main);
                    if (close) break;
                }
                WaitForSingleObject(process.h, 40);
            }
        }
#endif
        if (!close && identified && alive() && profile && title && owns() && correctTitle()) {
            requestClose(main);
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
            if (!normal && fixture && owns() && correctTitle()) {
                forced = TerminateProcess(process.h, 13) != FALSE;
                if (forced) WaitForSingleObject(process.h, 2000);
            }
#endif
        }
#ifdef CONTINUITY_OBSERVE_ONLY
        watchDone = true;
        if (closeWatch.joinable()) closeWatch.join();
#endif
        if (process.h && !alive()) { exited = qpc(); GetExitCodeProcess(process.h, &exitCode); }
    }
    void report(int code, const char* reason) {
        std::ostringstream s;
        s << "{\"mode\":\"" << mode << "\",\"stableChecked\":" << stableChecked
          << ",\"code\":" << code << ",\"reason\":\"" << reason << "\",\"hz\":" << hz
          << ",\"pid\":" << pid << ",\"creation\":\"" << created << "\",\"earliest\":\"" << earliest << "\",\"latest\":\"" << latest
          << "\",\"identified\":" << identified << ",\"profile\":" << profile << ",\"fixture\":" << fixture << ",\"title\":" << title
          << ",\"mainHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(main)) << "\""
          << ",\"route\":\"" << (capture.native ? "native" : comparing() ? "web" : "default") << "\""
          << ",\"tauriHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(tauri)) << "\",\"tauriAt\":" << tauriAt
          << ",\"containerAt\":" << containerAt << ",\"controllerWindowAt\":" << controllerWindowAt
          << ",\"containerHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(container)) << "\""
          << ",\"controllerChild\":\"" << hexptr(reinterpret_cast<uintptr_t>(controllerChild)) << "\""
          << ",\"controllerPid\":" << controllerPid << ",\"controllerCreated\":\"" << controllerCreated << "\""
          << ",\"richHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(rich.hwnd)) << "\",\"richAt\":" << richAt
          << ",\"controlTextAt\":" << controlTextAt << ",\"richVerified\":" << richVerified
          << ",\"nativeUnlocked\":" << nativeUnlocked << ",\"readOnlyAt\":" << readOnlyAt
          << ",\"firstMainWindow\":" << firstMain << ",\"profileAt\":" << profileAt << ",\"titleAt\":" << titleAt
          << ",\"foregroundAt\":" << foregroundAt << ",\"editorAt\":" << editorAt << ",\"focusedAt\":" << focusedAt
          << ",\"foreground\":" << hadForeground << ",\"launch\":" << launch << ",\"returned\":" << returned << ",\"bound\":" << bound
          << ",\"writable\":" << writable << ",\"send\":" << send << ",\"sent\":" << sent << ",\"echo\":" << echo
          << ",\"undo\":" << undo << ",\"undoSent\":" << undoSent << ",\"restored\":" << restored << ",\"finish\":" << finish
          << ",\"focusPid\":" << keyPid << ",\"focusThread\":" << keyThread << ",\"focusCreated\":\"" << focusCreated
          << "\",\"focusHwnd\":\"" << hexptr(reinterpret_cast<uintptr_t>(keyFocus)) << "\",\"rail\":" << box(railRect)
          << ",\"stableStart\":" << stableStart << ",\"stableEnd\":" << stableEnd << ",\"stableFlushes\":" << stableFlushes
          << ",\"editor\":" << box(editorRect) << ",\"editorLength\":" << editorLength << ",\"insertion\":" << insertion
          << ",\"pageOffset\":" << pageOffset << ",\"pageLength\":" << pageLength << ",\"pageChecked\":" << pageChecked
          << ",\"insertionOffset\":" << insertionOffset << ",\"echoExact\":" << echoExact << ",\"undoExact\":" << undoExact
          << ",\"navigation\":" << navigation << ",\"close\":" << close << ",\"exited\":" << exited << ",\"forced\":" << forced
          << ",\"exitCode\":" << exitCode << ",\"normal\":" << normal << ",\"captureError\":\"" << capture.error
          << "\",\"captureHRESULT\":\"" << hex32(capture.errorCode) << "\",\"first\":" << capture.first << ",\"last\":" << capture.last
          << ",\"maxAcquireInterval\":" << capture.maxWait << ",\"maxAcquireWait\":" << capture.maxAcquireWait
          << ",\"maxInspect\":" << capture.maxInspect << ",\"timeouts\":" << capture.timeouts << ",\"pointerOnly\":" << capture.pointers
          << ",\"windowRuns\":" << capture.trace.events.size() << ",\"overlayChecks\":" << capture.overlay.json()
          << ",\"displayHz\":" << capture.desktop.display_frequency_hz << ",\"screen\":" << box(capture.desktop.screen) << "}\n";
        stream_message(STD_OUTPUT_HANDLE, s.str());
    }
};
// Both the synthetic transport test and the actual observer require the
// explicit CLI mode and a non-inheritable pipe before writing any bytes.
struct Command {
    int argc = 0;
    wchar_t** args = CommandLineToArgvW(GetCommandLineW(), &argc);
    HANDLE sink = GetStdHandle(STD_OUTPUT_HANDLE);
    ~Command() { if (args) LocalFree(args); }
    bool valid() const {
        if (!args || argc != 8 || wcscmp(args[1], modeFlag)) return false;
        for (int i = 2; i < argc; ++i) if (!args[i][0]) return false;
#ifdef CONTINUITY_OBSERVE_ONLY
        const bool native = !wcscmp(args[5], L"compare-native");
        if (!native && wcscmp(args[5], L"compare-web") && wcscmp(args[5], L"open") && wcscmp(args[5], L"reopen")) return false;
        wchar_t route[32]{};
        SetLastError(ERROR_SUCCESS);
        const auto length = GetEnvironmentVariableW(L"INKSTONE_STARTUP_MODE", route, ARRAYSIZE(route));
        if (native ? (length != 6 || wcscmp(route, L"native")) : (length || GetLastError() != ERROR_ENVVAR_NOT_FOUND)) return false;
        if (GetFileType(sink) != FILE_TYPE_PIPE || !SetHandleInformation(sink, HANDLE_FLAG_INHERIT, 0)) return false;
#endif
        return true;
    }
};
} // namespace continuity

#ifdef CONTINUITY_PIPE_TEST
// No real window access. Test region arithmetic with synthetic regions in
// window-local coordinates, including a one-pixel overlap and a cutout.
bool overlayTest(continuity::OverlayChecks& counts) {
    using namespace continuity;
    const RECT area{-20, -30, 50, 60};
    OverlayInfo info;
    auto check = [&](const char* expected, bool hole = false) {
        const auto result = overlayBlock(area, info, [&](OverlayInfo& mock, HRGN shape) {
            if (!shape || !SetRectRgn(shape, 0, 0, 200, 200)) { mock.region = ERROR; return; }
            if (hole) {
                Region cut{CreateRectRgn(20, 20, 90, 110)};
                mock.region = cut.h ? CombineRgn(shape, shape, cut.h, RGN_DIFF) : ERROR;
            }
        }, counts);
        return expected ? result && !strcmp(result, expected) : !result;
    };
    if (!check("overlay_bounds_unavailable")) return false;
    info.minimized = true; if (!check(nullptr)) return false;
    info.minimized = false; info.cloaked = true; if (!check(nullptr)) return false;
    info.cloaked = false; info.boundsKnown = true;
    info.bounds = {0, 0, -1, 1}; if (!check("overlay_bounds_invalid")) return false;
    info.bounds = {0, 1, 0, 12}; if (!check(nullptr)) return false;
    info.bounds = {0, 1, 12, 1}; if (!check(nullptr)) return false;
    info.bounds = {50, 10, 52, 11}; if (!check(nullptr)) return false;
    info.bounds.left = 49; if (!check("overlay_style_unavailable")) return false;
    info.styleKnown = true; if (!check("overlay_no_region_or_unknown")) return false;
    info.region = SIMPLEREGION; if (!check("overlay")) return false;
    info.bounds = {-40, -50, 160, 150}; if (!check(nullptr, true)) return false;
    ++info.bounds.left; if (!check("overlay", true)) return false;
    info.region = NULLREGION; if (!check(nullptr)) return false;
    info.region = ERROR; info.style = WS_EX_TRANSPARENT; if (!check("overlay_no_region_or_unknown")) return false;
    info.style |= WS_EX_LAYERED; info.alpha = 0; info.flags = LWA_ALPHA;
    if (!check("overlay_layered_unknown")) return false;
    info.alphaKnown = true; info.flags = LWA_COLORKEY; if (!check("overlay_layered_unknown")) return false;
    info.flags = LWA_ALPHA; info.alpha = 1; if (!check("overlay_no_region_or_unknown")) return false;
    info.alpha = 0; if (!check(nullptr)) return false;
    info.boundsKnown = false; return check("overlay_bounds_unavailable");
}
// Supply metadata only, including a previous crop, to the exact gate used
// before any GPU copy. There is no desktop device in this executable.
bool readbackTest() {
    using namespace continuity;
    Capture capture;
    capture.identityAt = 102;
    capture.images.push_back({{0, 0, 320, 240}, {}});
    Witness pre;
    pre.state = "hint"; pre.owner = 77; pre.at = 106; pre.dpi = 96; pre.run = 1;
    pre.rect = {0, 0, 320, 240}; pre.window = reinterpret_cast<HWND>(uintptr_t(1));
    Witness after = pre; after.at = 112;
    auto allowed = [&](Witness a, Witness b) {
        Frame f;
        f.begin = 107; f.present = 110; f.acquired = 111;
        return capture.allowReadback(f, 77, a, {}, b);
    };
    if (!allowed(pre, after)) return false;
    Witness missing = after; missing.state = "absent"; missing.window = nullptr;
    if (allowed(pre, missing)) return false;
    Witness blocked = after; blocked.state = "occluded"; blocked.blocked = "overlay";
    if (allowed(pre, blocked)) return false;
    blocked.at = pre.at;
    if (allowed(blocked, after)) return false;
    Witness interrupted = after; interrupted.run += 2;
    if (allowed(pre, interrupted)) return false;
    Witness foreign = after; foreign.owner = 78;
    if (allowed(pre, foreign)) return false;
    auto moved = after; ++moved.rect.left;
    if (allowed(pre, moved)) return false;
    capture.trace.tick(pre); capture.trace.tick(missing);
    after.at = 113; capture.trace.tick(after);
    if (capture.trace.events.size() != 3 || capture.trace.events[1].window ||
        !IsRectEmpty(&capture.trace.events[1].rect) || strcmp(capture.trace.events[1].state, "absent")) return false;
    Witness main = after; main.window = reinterpret_cast<HWND>(uintptr_t(2)); main.state = "main";
    capture.trace.tick(main);
    if (allowed(pre, after) || allowed(pre, main)) return false;
    pre = main; pre.at = 106;
    return allowed(pre, main);
}
// A separate synthetic-only executable has no launch, desktop acquisition,
// UIA or cleanup entry point. Exercise the actual output path and pipe framing.
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    using namespace continuity;
    Command command;
    if (!command.valid()) return 2;
    HANDLE sink = command.sink;
    Capture c;
    hz = 1000;
    if (!overlayTest(c.overlay) || !readbackTest()) return 1;
    c.pid = 77; c.created = 200;
    Frame f;
    const bool native = !wcscmp(command.args[5], L"compare-native");
    const bool web = !wcscmp(command.args[5], L"compare-web");
    if (native || web) {
        // Feed the real page checker a synthetic control readback in CRLF
        // units. Corrupting one character after the marker must be detected.
        Round test;
        test.file = command.args[3]; test.expected = command.args[7]; test.role = command.args[5];
        test.capture.native = native;
        std::ifstream input(test.file.c_str(), std::ios::binary);
        input.seekg(3);
        std::string page(native ? 65533 : 60000, '\0');
        if (!input.read(page.data(), page.size())) return 2;
        for (char value : page) {
            if (value == '\n') test.original.push_back('\r');
            test.original.push_back(wchar_t(value));
        }
        try { test.checkPage(); } catch (...) { return 2; }
        if (!test.pageChecked || test.pageOffset != 0 || size_t(test.pageLength) != page.size()) return 2;
        test.original.back() = L'!';
        try { test.checkPage(); return 1; }
        catch (const Stop& stop) { if (stop.code != 1 || strcmp(stop.reason, "editor_data_mismatch")) return 1; }
    }
    if (native || web || !wcscmp(command.args[5], L"reopen")) {
        // Four fixed-size synthetic crops supplied through stdin. This tests
        // multi-chunk output and the same per-frame journal as a normal run.
        HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        if (GetFileType(input) != FILE_TYPE_PIPE) return 2;
        f.seq = 1; f.state = "baseline"; f.present = 90; f.acquired = 91;
        c.frames.push_back(f);
        for (unsigned i = 1; i <= 4; ++i) {
            f.state = i == 1 ? "hint" : "main";
            f.window = reinterpret_cast<HWND>(uintptr_t(i == 1 ? 1 : 2));
            f.rect = i == 1 ? RECT{195, 115, 625, 355} : RECT{0, 0, 820, 470};
            if (native && i > 1) f.body = {reinterpret_cast<HWND>(uintptr_t(3)), {140, 82, 794, 445}};
            f.dpi = 96; f.bracketed = true; f.paper = 900; f.foreground = true;
            f.seq = i + 1; f.image = i; f.accumulated = 1;
            f.previous = f.present; f.present = 100 + 10 * i; f.preAt = f.present - 4;
            f.begin = f.present - 3; f.acquired = f.present + 1; f.inspected = f.acquired + 1;
            if (native || web) {
                Witness step;
                step.owner = 77; step.state = f.state; step.window = f.window; step.rect = f.rect;
                step.at = f.preAt; c.trace.tick(step);
                step.at = f.inspected; c.trace.tick(step);
                if (i == 4) { step.at = 801; c.trace.tick(step); }
            }
            Image img{f.rect, std::vector<unsigned char>(size_t(width(f.rect)) * height(f.rect) * 4)};
            size_t pos = 0;
            while (pos < img.pixels.size()) {
                DWORD got = 0;
                if (!ReadFile(input, img.pixels.data() + pos, DWORD(img.pixels.size() - pos), &got, nullptr) || !got) return 2;
                pos += got;
            }
            c.frames.push_back(f); c.images.push_back(std::move(img));
        }
        c.write(command.args[6], true);
        std::string route = R"("title":1,)";
        if (native || web) {
            route = R"("tauriHwnd":"0x2","tauriAt":105,"containerAt":124,"controllerWindowAt":129,"focusedAt":141,"pageOffset":0,)";
            route += R"("containerHwnd":"0x4","controllerChild":"0x5","controllerPid":78,"controllerCreated":"210","windowRuns":2,)";
            route += native ? R"("route":"native","title":0,"richHwnd":"0x3","richAt":116,"richVerified":1,"nativeUnlocked":1,"controlTextAt":118,"pageLength":65533,)"
                            : R"("route":"web","title":1,"controlTextAt":147,"pageLength":60000,)";
        }
        stream_message(STD_OUTPUT_HANDLE, "{" + route + R"("mode":"observe-only","synthetic":true,"pid":77,"creation":"200","mainHwnd":"0x2","hz":1000,"displayHz":100,"bound":102,"identified":1,"profile":1,"fixture":1,"pageChecked":1,"launch":100,"first":91,"last":801,"finish":802,"code":0,"normal":true,"foreground":1,"editor":[140,82,794,445],"rail":[804,82,820,445],"earliest":"190","latest":"205","writable":145,"stableStart":150,"stableEnd":800,"stableFlushes":65,"stableChecked":801})" "\n");
        return c.pipeSamples(sink) ? 0 : 2;
    }
    f.state = "main"; f.window = reinterpret_cast<HWND>(uintptr_t(2));
    f.rect = {0, 0, 4, 1}; f.dpi = 96; f.bracketed = true;
    for (unsigned i = 1; i <= 3; ++i) {
        f.seq = i; f.image = i == 1 ? 1 : 2;
        f.reused = i == 3;
        f.preAt = 100 + 10 * i; f.begin = f.preAt + 1;
        f.present = f.begin + 1; f.acquired = f.present + 1; f.inspected = f.acquired + 1;
        c.frames.push_back(f);
    }
    c.images.push_back({f.rect, {1, 0, 2, 3, 4, 10, 5, 6, 7, 255, 8, 9, 11, 13, 12, 14}});
    c.images.push_back({f.rect, {1, 36, 2, 3, 4, 252, 5, 6, 7, 126, 8, 9, 11, 157, 12, 14}});
    c.write(command.args[6], true);
    stream_message(STD_OUTPUT_HANDLE, "{\"mode\":\"observe-only\",\"synthetic\":true,\"pid\":77,\"creation\":\"200\",\"mainHwnd\":\"0x2\","
        "\"hz\":1000,\"bound\":102,\"identified\":1,\"profile\":1,\"title\":1,\"fixture\":1,\"pageChecked\":1,\"overlayChecks\":" + c.overlay.json() + "}\n");
    return c.pipeSamples(sink) ? 0 : 2;
}
#else
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    using namespace continuity;
    Command command;
    LARGE_INTEGER frequency{};
    if (!command.valid() || !QueryPerformanceFrequency(&frequency)) return 2;
    const auto args = command.args;
    hz = frequency.QuadPart;
    Round r;
    r.exe = args[2]; r.file = args[3]; r.pipe = args[4]; r.role = args[5]; r.out = args[6]; r.expected = args[7];
    wchar_t profile[32768]{}, workspace[32768]{};
    const DWORD userLength = GetEnvironmentVariableW(L"INKSTONE_USER_DATA", profile, ARRAYSIZE(profile));
    const DWORD rootLength = GetEnvironmentVariableW(L"INKSTONE_WORKSPACE", workspace, ARRAYSIZE(workspace));
    if (!userLength || userLength >= ARRAYSIZE(profile) || !rootLength || rootLength >= ARRAYSIZE(workspace) ||
        r.file.substr(0, r.file.find_last_of(L"\\")) != workspace ||
        std::wstring(profile).substr(0, std::wstring(profile).find_last_of(L"\\")) + L"\\workspace" != workspace ||
        r.file.find(L"\\continuity-") == std::wstring::npos || r.expected.find(L"Inkstone ") != 0 ||
        r.pipe.find(L"\\\\.\\pipe\\Inkstone-Tauri-v1-") != 0) return 2;
    if (r.role != L"open" && r.role != L"reopen"
#ifdef CONTINUITY_EXCLUSIVE_DESKTOP
        && !r.seed()
#else
        && !r.comparing()
#endif
    ) return 2;
    r.capture.native = r.role == L"compare-native";
    if (r.comparing() && r.expected != L"Inkstone 000000") return 2;
    int status = 0; const char* reason = "ok";
    try { r.measure(); }
    catch (const Stop& e) { status = e.code; reason = e.reason; }
    catch (...) { status = 2; reason = "measurement_exception"; }
    r.cleanup();
#ifdef CONTINUITY_OBSERVE_ONLY
    if (r.watchExpired && (!status || !strcmp(reason, "unexpected_exit"))) {
        status = 2; reason = "recorder_watch_timeout";
    }
#endif
    if (!status && !r.normal) { status = 1; reason = "normal_close_failed"; }
    if (!status && r.capture.failed) { status = 2; reason = "capture_failed"; }
    if (r.fixture) {
        try { r.checkPage(); }
        catch (const Stop& e) { if (status != 1) { status = e.code; reason = e.reason; } }
        catch (...) { if (!status) { status = 2; reason = "page_check_exception"; } }
    }
    const bool pathVerified = r.capture.native ? r.richVerified && r.rich.hwnd && r.tauri == r.main : r.title;
    bool verified = r.identified && r.profile && pathVerified && r.fixture && r.pageChecked &&
        std::all_of(r.capture.frames.begin(), r.capture.frames.end(), [&](const Frame& f) {
            return !f.image || (f.bracketed && (!strcmp(f.state, "hint") ||
                (f.window == r.main && (!r.capture.native || f.body.hwnd == r.rich.hwnd))));
        });
    if (r.pageChecked && !verified && !status) { status = 2; reason = "pixel_window_changed"; }
    // An exception during a post-copy check can leave an unjournaled tail.
    // It must never enter the output pipe, even in a failed measurement.
    unsigned acceptedImages = 0;
    if (verified) for (const auto& f : r.capture.frames) acceptedImages = std::max(acceptedImages, f.image);
    r.capture.discardUnverified(acceptedImages);
    try { r.capture.write(r.out, verified); }
    catch (const Stop& e) { verified = false; if (!status) { status = e.code; reason = e.reason; } }
    r.report(status, reason);
#ifdef CONTINUITY_OBSERVE_ONLY
    try { if (verified && !r.capture.pipeSamples(command.sink)) return status == 1 ? 1 : 2; }
    catch (...) { return status == 1 ? 1 : 2; }
#endif
    return status;
}
#endif
