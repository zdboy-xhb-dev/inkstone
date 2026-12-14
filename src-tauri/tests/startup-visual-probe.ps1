param(
    [string] $ConfigPath = '',
    [switch] $SelfTest,
    [switch] $CaptureSelfTest,
    [string] $AnalyzeFrame = '',
    [string] $AnalyzeTheme = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

$references = @(
    [System.Drawing.Bitmap].Assembly.Location,
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.AutomationIdentifier].Assembly.Location,
    [System.Windows.Rect].Assembly.Location
)

Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class StartupVisualProbe
{
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_SCANCODE = 0x0008;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint WM_CLOSE = 0x0010;
    private const uint GA_ROOT = 2;
    private const uint SRCCOPY = 0x00CC0020;
    private const uint DIB_RGB_COLORS = 0;
    private const uint SEE_MASK_NOCLOSEPROCESS = 0x00000040;
    private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    private const int SAMPLE_WIDTH = 240;
    private const int SAMPLE_HEIGHT = 150;
    private const int CONTENT_WIDTH = 640;
    private const int CONTENT_HEIGHT = 360;
    private const int TYPING_WIDTH = 480;
    private const int TYPING_HEIGHT = 300;
    private const int LAUNCH_WIDTH = 480;
    private const int LAUNCH_HEIGHT = 300;
    private const int FRAME_PIXEL_DELTA = 16;
    private const int FRAME_CHANGED_MIN = 120;
    private const double FRAME_MEAN_MIN = 1.0;
    private const int MAIN_QUIET_MS = 120;
    private const int MAIN_CHANGED_MIN = 120;
    private const double MAIN_LUMA_STD_MIN = 5.0;
    private const double MAIN_EDGE_MIN = 0.0025;
    private const int TYPING_CHANGED_MIN = 40;
    private const int TYPING_TIMEOUT_MS = 1500;
    private const int CLOSE_TIMEOUT_MS = 5000;

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; public POINT(int x, int y) { X = x; Y = y; } }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        public uint bmiColors0;
        public uint bmiColors1;
        public uint bmiColors2;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mouse;
        [FieldOffset(0)] public KEYBDINPUT keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion data;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHELLEXECUTEINFO
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        public string lpVerb;
        public string lpFile;
        public string lpParameters;
        public string lpDirectory;
        public int nShow;
        public IntPtr hInstApp;
        public IntPtr lpIDList;
        public string lpClass;
        public IntPtr hkeyClass;
        public uint dwHotKey;
        public IntPtr hIcon;
        public IntPtr hProcess;
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr data);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder result, int maxCount);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int virtualKey);
    [DllImport("user32.dll")]
    private static extern bool SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr window, IntPtr dc);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out RECT value, int size);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out uint value, int size);

    private static bool IsWindowPresented(IntPtr window)
    {
        if (!IsWindowVisible(window)) return false;
        uint cloaked;
        // DWMWA_CLOAKED distinguishes a prewarmed HWND from desktop pixels.
        return DwmGetWindowAttribute(window, 14, out cloaked, sizeof(uint)) == 0 && cloaked == 0;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint command);

    private static bool SameBounds(RECT a, RECT b)
    {
        return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
    }

    private static bool Overlaps(RECT a, RECT b)
    {
        // GetWindowRect uses exclusive right/bottom coordinates. A zero-size
        // positioning window inside the ROI cannot cover even one pixel.
        return Math.Max(a.Left, b.Left) < Math.Min(a.Right, b.Right) &&
            Math.Max(a.Top, b.Top) < Math.Min(a.Bottom, b.Bottom);
    }

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern uint GetWindowStyle(IntPtr hwnd, int index);
    [DllImport("user32.dll")]
    private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")]
    private static extern int GetWindowRgn(IntPtr hwnd, IntPtr region);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")]
    private static extern int CombineRgn(IntPtr destination, IntPtr first, IntPtr second, int operation);

    private static bool ZeroOpacity(uint style, bool success, uint flags, byte alpha)
    {
        // Neither WS_EX_TRANSPARENT (paint order), hit testing nor a color key
        // proves a transparent surface. Require a global LWA_ALPHA of zero.
        return (style & 0x80000u) != 0 && success && (flags & 2u) != 0 && alpha == 0;
    }

    private static int RegionOverlap(IntPtr region, RECT bounds, RECT area)
    {
        long x = (long)Math.Max(bounds.Left, area.Left) - bounds.Left;
        long y = (long)Math.Max(bounds.Top, area.Top) - bounds.Top;
        long right = (long)Math.Min(bounds.Right, area.Right) - bounds.Left;
        long bottom = (long)Math.Min(bounds.Bottom, area.Bottom) - bounds.Top;
        if (right > int.MaxValue || bottom > int.MaxValue || x >= right || y >= bottom) return 0;
        IntPtr crop = CreateRectRgn((int)x, (int)y, (int)right, (int)bottom);
        if (crop == IntPtr.Zero) return 0;
        try { return CombineRgn(crop, region, crop, 1); } // RGN_AND
        finally { DeleteObject(crop); }
    }

    private static string OverlayClass(IntPtr window, RECT area)
    {
        if (!IsWindow(window)) return "unknown-hwnd";
        if (!IsWindowVisible(window)) return IsWindow(window) ? "hidden" : "unknown-hwnd";
        if (IsIconic(window)) return "minimized";
        uint cloak;
        bool known = DwmGetWindowAttribute(window, 14, out cloak, sizeof(uint)) == 0;
        if (known && cloak != 0) return "cloaked";
        RECT b;
        if (!GetWindowRect(window, out b) || b.Left > b.Right || b.Top > b.Bottom) return "unknown-bounds";
        if (b.Left == b.Right || b.Top == b.Bottom) return "empty-bounds";
        if (!Overlaps(area, b)) return "outside";
        if (!known) return "unknown-cloak";
        uint style = GetWindowStyle(window, -20); // GWL_EXSTYLE
        if ((style & 0x80000u) != 0)
        {
            uint key, flags;
            byte alpha;
            bool ok = GetLayeredWindowAttributes(window, out key, out alpha, out flags);
            if (ZeroOpacity(style, ok, flags, alpha)) return "alpha-zero";
        }
        IntPtr region = CreateRectRgn(0, 0, 0, 0);
        if (region == IntPtr.Zero) return "unknown-region";
        try
        {
            int shape = GetWindowRgn(window, region);
            // ERROR also means no explicit region. Never infer an empty
            // window from ERROR, or guess mirroring for a right-to-left DC.
            if (shape == 1) return "empty-region";
            if (shape != 2 && shape != 3) return "unknown-region";
            if ((style & 0x400000u) != 0 || style == 0) return "unknown-layout";
            int overlap = RegionOverlap(region, b, area);
            if (overlap == 1) return "outside-region";
            return overlap == 2 || overlap == 3 ? "intersecting" : "unknown-region";
        }
        finally { DeleteObject(region); }
    }

    private static bool ProvenClear(string reason)
    {
        return reason == "hidden" || reason == "minimized" || reason == "cloaked" ||
            reason == "empty-bounds" || reason == "outside" || reason == "alpha-zero" ||
            reason == "empty-region" || reason == "outside-region";
    }

    private static string Blocked(Launched process, IntPtr hwnd, RECT area, bool foreground)
    {
        if (!process.Owns(hwnd)) return "identity";
        if (!IsWindowPresented(hwnd) || IsIconic(hwnd)) return "hidden-or-cloaked";
        if (foreground && !IsAppForeground(hwnd, process.Id)) return "foreground";
        RECT bounds = WindowBounds(hwnd);
        if (area.Left < bounds.Left || area.Top < bounds.Top || area.Right > bounds.Right || area.Bottom > bounds.Bottom) return "outside-window";
        if (CountOwnedPoints(hwnd, process.Id, area) != 5) return "point-ownership";
        // Count window checks before and after each capture, never identities,
        // titles, coordinates, contents or surface properties of other apps.
        Dictionary<string, int> counts = foreground ? process.MainOverlays : process.EarlyOverlays;
        int remaining = 512;
        for (IntPtr w = GetWindow(hwnd, 3); w != IntPtr.Zero; w = GetWindow(w, 3))
        {
            if (--remaining == 0) return "unstable-z-order";
            string reason = OverlayClass(w, area);
            if (!IsWindow(w)) reason = "unknown-hwnd";
            int count;
            counts.TryGetValue(reason, out count);
            counts[reason] = count + 1;
            if (!ProvenClear(reason)) return "overlay";
        }
        return null;
    }

    private static string Sample(Launched process, IntPtr hwnd, RECT area, bool foreground, ScreenSampler sampler,
        byte[] pixels, string stage, Stopwatch watch, double baseline, List<object> events, out double start, out double end)
    {
        string reason = Blocked(process, hwnd, area, foreground);
        start = Now(watch);
        if (reason == null && !sampler.Capture(area, pixels)) reason = "bitblt";
        end = Now(watch);
        if (reason == null) reason = Blocked(process, hwnd, area, foreground);
        if (reason == null && (stage == "early" || stage == "main") &&
            !SameBounds(area, CenterCrop(WindowBounds(hwnd), CONTENT_WIDTH, CONTENT_HEIGHT))) reason = "moved";
        AddEvent(events, "sample", watch, baseline, Extra("stage", stage, "start", Delta(start, baseline),
            "end", Delta(end, baseline), "blocked", reason));
        return reason;
    }

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")]
    private static extern bool SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll")]
    private static extern bool BitBlt(IntPtr destination, int destinationX, int destinationY, int width, int height, IntPtr source, int sourceX, int sourceY, uint operation);
    [DllImport("gdi32.dll")]
    private static extern bool StretchBlt(IntPtr destination, int destinationX, int destinationY, int destinationWidth, int destinationHeight, IntPtr source, int sourceX, int sourceY, int sourceWidth, int sourceHeight, uint operation);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO info, uint usage, out IntPtr bits, IntPtr section, uint offset);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ShellExecuteEx(ref SHELLEXECUTEINFO info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetProcessId(IntPtr process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("winmm.dll")]
    private static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")]
    private static extern uint timeEndPeriod(uint period);

    private sealed class WindowChoice
    {
        public IntPtr Handle;
        public string ClassName;
        public string Title;
        public RECT Bounds;
        public bool Visible;
        public long Area;
        public string Selection;
    }

    private sealed class FrameStats
    {
        public int ChangedBaseline;
        public double MeanBaseline;
        public int ChangedPrevious;
        public double MeanPrevious;
        public double LumaStd;
        public double EdgeFraction;
        public int ChangedLeft = -1;
        public int ChangedTop = -1;
        public int ChangedRight = -1;
        public int ChangedBottom = -1;
        public int ChangedWidth;
        public int ChangedHeight;
    }

    private sealed class FrameAnalyzer
    {
        private readonly int width;
        private readonly int height;
        private readonly int count;
        private readonly double[] luma;

        public FrameAnalyzer(int width, int height)
        {
            this.width = width;
            this.height = height;
            count = width * height;
            luma = new double[count];
        }

        public void Analyze(byte[] frame, byte[] baseline, byte[] previous, out FrameStats stats)
        {
            stats = new FrameStats();
            if (frame == null || frame.Length < count * 4) return;
            double lumaSum = 0.0;
            double lumaSquare = 0.0;
            long baselineDiff = 0;
            long previousDiff = 0;
            for (int index = 0; index < count; index++)
            {
                int offset = index * 4;
                int blue = frame[offset];
                int green = frame[offset + 1];
                int red = frame[offset + 2];
                double value = 0.114 * blue + 0.587 * green + 0.299 * red;
                luma[index] = value;
                lumaSum += value;
                lumaSquare += value * value;
                if (baseline != null && baseline.Length >= frame.Length)
                {
                    int db = Math.Abs(blue - baseline[offset]);
                    int dg = Math.Abs(green - baseline[offset + 1]);
                    int dr = Math.Abs(red - baseline[offset + 2]);
                    baselineDiff += db + dg + dr;
                    int maximum = Math.Max(db, Math.Max(dg, dr));
                    if (maximum > FRAME_PIXEL_DELTA)
                    {
                        stats.ChangedBaseline++;
                        int x = index % width;
                        int y = index / width;
                        if (stats.ChangedLeft < 0 || x < stats.ChangedLeft) stats.ChangedLeft = x;
                        if (stats.ChangedTop < 0 || y < stats.ChangedTop) stats.ChangedTop = y;
                        if (stats.ChangedRight < 0 || x > stats.ChangedRight) stats.ChangedRight = x;
                        if (stats.ChangedBottom < 0 || y > stats.ChangedBottom) stats.ChangedBottom = y;
                    }
                }
                if (previous != null && previous.Length >= frame.Length)
                {
                    int pb = Math.Abs(blue - previous[offset]);
                    int pg = Math.Abs(green - previous[offset + 1]);
                    int pr = Math.Abs(red - previous[offset + 2]);
                    previousDiff += pb + pg + pr;
                    int maximum = Math.Max(pb, Math.Max(pg, pr));
                    if (maximum > FRAME_PIXEL_DELTA) stats.ChangedPrevious++;
                }
            }
            if (baseline != null) stats.MeanBaseline = baselineDiff / (double)(count * 3);
            if (previous != null) stats.MeanPrevious = previousDiff / (double)(count * 3);
            if (stats.ChangedLeft >= 0)
            {
                stats.ChangedWidth = stats.ChangedRight - stats.ChangedLeft + 1;
                stats.ChangedHeight = stats.ChangedBottom - stats.ChangedTop + 1;
            }
            double mean = lumaSum / count;
            double variance = lumaSquare / count - mean * mean;
            stats.LumaStd = variance > 0.0 ? Math.Sqrt(variance) : 0.0;
            int edges = 0;
            for (int y = 0; y < height; y++)
            {
                int row = y * width;
                for (int x = 0; x < width; x++)
                {
                    int index = row + x;
                    bool edge = false;
                    if (x + 1 < width && Math.Abs(luma[index] - luma[index + 1]) > 10.0) edge = true;
                    if (!edge && y + 1 < height && Math.Abs(luma[index] - luma[index + width]) > 10.0) edge = true;
                    if (edge) edges++;
                }
            }
            stats.EdgeFraction = edges / (double)count;
        }
    }

    private sealed class ScreenSampler : IDisposable
    {
        private IntPtr screenDc;
        private IntPtr memoryDc;
        private IntPtr bitmap;
        private IntPtr previousBitmap;
        private IntPtr bits;
        private byte[] unscaled;
        [DllImport("gdi32.dll")] private static extern bool GdiFlush();
        public readonly int Width;
        public readonly int Height;
        public readonly int Size;
        private bool disposed;

        // This legacy sampler depends on a pre-launch reference and on
        // unowned background pixels when a window is missing. No command-line
        // flag proves their ownership. Fail before even acquiring a desktop DC.
        private static void RequireOwnedSource()
        {
            throw new NotSupportedException("Legacy desktop sampling has no attributable pre-launch source.");
        }

        public ScreenSampler(int width, int height)
        {
            RequireOwnedSource();
            Width = width;
            Height = height;
            Size = width * height * 4;
            screenDc = GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero) throw new InvalidOperationException("Cannot open the screen device context.");
            memoryDc = CreateCompatibleDC(screenDc);
            if (memoryDc == IntPtr.Zero) throw new InvalidOperationException("Cannot create a memory device context.");
            BITMAPINFO info = new BITMAPINFO();
            info.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = 0;
            bitmap = CreateDIBSection(screenDc, ref info, DIB_RGB_COLORS, out bits, IntPtr.Zero, 0);
            if (bitmap == IntPtr.Zero || bits == IntPtr.Zero) throw new InvalidOperationException("Cannot create a DIB section.");
            previousBitmap = SelectObject(memoryDc, bitmap);
            SetStretchBltMode(memoryDc, 4);
        }

        public bool Capture(RECT source, byte[] target)
        {
            if (disposed || target == null || target.Length < Size) return false;
            int width = source.Right - source.Left;
            int height = source.Bottom - source.Top;
            if (width <= 0 || height <= 0) return false;
            bool copied;
            if (width == Width && height == Height)
            {
                copied = BitBlt(memoryDc, 0, 0, Width, Height, screenDc, source.Left, source.Top, SRCCOPY);
            }
            else if (width <= Width && height <= Height)
            {
                // The startup hint can be smaller than the sampling buffer.
                // Use the exact same pixel centers as its launch reference.
                if (!BitBlt(memoryDc, 0, 0, width, height, screenDc, source.Left, source.Top, SRCCOPY) || !GdiFlush()) return false;
                if (unscaled == null) unscaled = new byte[Size];
                Marshal.Copy(bits, unscaled, 0, Size);
                RECT area = new RECT { Right = width, Bottom = height };
                CropScaled(unscaled, Width, Height, area, Width, Height, target, Width, Height);
                return true;
            }
            else
            {
                // Only the explicit capture self-test downsamples the screen.
                copied = StretchBlt(memoryDc, 0, 0, Width, Height, screenDc, source.Left, source.Top, width, height, SRCCOPY);
            }
            if (!copied || !GdiFlush()) return false;
            Marshal.Copy(bits, target, 0, Size);
            return true;
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            if (previousBitmap != IntPtr.Zero) SelectObject(memoryDc, previousBitmap);
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            if (memoryDc != IntPtr.Zero) DeleteDC(memoryDc);
            if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static double Now(Stopwatch watch)
    {
        return Math.Round(watch.Elapsed.TotalMilliseconds, 3);
    }

    private static double Delta(double value, double baseline)
    {
        return Math.Round(value - baseline, 3);
    }

    private static object Maybe(double value, bool valid)
    {
        return valid ? (object)Math.Round(value, 3) : null;
    }

    private static Dictionary<string, object> Extra(params object[] pairs)
    {
        Dictionary<string, object> value = new Dictionary<string, object>();
        for (int index = 0; index + 1 < pairs.Length; index += 2)
        {
            value[(string)pairs[index]] = pairs[index + 1];
        }
        return value;
    }

    private static void AddEvent(List<object> events, string name, Stopwatch watch, double baseline, Dictionary<string, object> extra)
    {
        Dictionary<string, object> item = new Dictionary<string, object>();
        item["event"] = name;
        item["t"] = Now(watch);
        if (extra != null)
        {
            foreach (KeyValuePair<string, object> pair in extra) item[pair.Key] = pair.Value;
        }
        events.Add(item);
    }

    private static void FinalizeEvents(List<object> events, double baseline)
    {
        foreach (object value in events)
        {
            Dictionary<string, object> item = value as Dictionary<string, object>;
            if (item == null || !item.ContainsKey("t")) continue;
            item["ms"] = Delta(Convert.ToDouble(item["t"], CultureInfo.InvariantCulture), baseline);
        }
    }

    private static string WindowClass(IntPtr window)
    {
        StringBuilder text = new StringBuilder(256);
        GetClassName(window, text, text.Capacity);
        return text.ToString();
    }

    private static string WindowTitle(IntPtr window)
    {
        StringBuilder text = new StringBuilder(1024);
        GetWindowText(window, text, text.Capacity);
        return text.ToString();
    }

    private static RECT WindowBounds(IntPtr window)
    {
        RECT bounds;
        try
        {
            if (DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, out bounds, Marshal.SizeOf(typeof(RECT))) == 0)
            {
                if (bounds.Right > bounds.Left && bounds.Bottom > bounds.Top) return bounds;
            }
        }
        catch
        {
        }
        GetWindowRect(window, out bounds);
        return bounds;
    }

    private static WindowChoice FindAppWindow(int processId, string preferredClass, string excludedClass, out List<WindowChoice> candidates)
    {
        List<WindowChoice> choices = new List<WindowChoice>();
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            int owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != processId) return true;
            string className = WindowClass(window);
            if (!string.IsNullOrEmpty(excludedClass) && string.Equals(className, excludedClass, StringComparison.Ordinal) && !string.Equals(preferredClass, excludedClass, StringComparison.Ordinal)) return true;
            RECT bounds = WindowBounds(window);
            long area = (long)(bounds.Right - bounds.Left) * (long)(bounds.Bottom - bounds.Top);
            if (area < 40000) return true;
            WindowChoice choice = new WindowChoice();
            choice.Handle = window;
            choice.ClassName = className;
            choice.Title = WindowTitle(window);
            choice.Bounds = bounds;
            choice.Visible = IsWindowPresented(window);
            choice.Area = area;
            choice.Selection = "";
            choices.Add(choice);
            return true;
        }, IntPtr.Zero);

        WindowChoice best = null;
        foreach (WindowChoice choice in choices)
        {
            if (string.Equals(choice.ClassName, preferredClass, StringComparison.Ordinal))
            {
                if (best == null || choice.Area > best.Area) best = choice;
            }
        }
        if (best != null)
        {
            best.Selection = "class";
            candidates = choices;
            return best;
        }
        foreach (WindowChoice choice in choices)
        {
            if (!choice.Visible) continue;
            if (best == null || choice.Area > best.Area) best = choice;
        }
        if (best != null)
        {
            best.Selection = "largest-visible";
            candidates = choices;
            return best;
        }
        foreach (WindowChoice choice in choices)
        {
            if (best == null || choice.Area > best.Area) best = choice;
        }
        if (best != null)
        {
            best.Selection = "largest-hidden";
        }
        candidates = choices;
        return best;
    }

    private static WindowChoice FindWindowByClass(int processId, string className)
    {
        if (string.IsNullOrEmpty(className)) return null;
        WindowChoice best = null;
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            int owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != processId) return true;
            if (!string.Equals(WindowClass(window), className, StringComparison.Ordinal)) return true;
            RECT bounds = WindowBounds(window);
            long area = (long)(bounds.Right - bounds.Left) * (long)(bounds.Bottom - bounds.Top);
            if (area < 1000) return true;
            if (best == null || area > best.Area)
            {
                WindowChoice choice = new WindowChoice();
                choice.Handle = window;
                choice.ClassName = className;
                choice.Title = WindowTitle(window);
                choice.Bounds = bounds;
                choice.Visible = IsWindowPresented(window);
                choice.Area = area;
                choice.Selection = "class";
                best = choice;
            }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    private static void CropScaled(byte[] source, int sourceWidth, int sourceHeight, RECT sourceRect, int screenWidth, int screenHeight, byte[] target, int targetWidth, int targetHeight)
    {
        if (source == null || target == null) return;
        int rectWidth = sourceRect.Right - sourceRect.Left;
        int rectHeight = sourceRect.Bottom - sourceRect.Top;
        if (rectWidth <= 0 || rectHeight <= 0 || screenWidth <= 0 || screenHeight <= 0) return;
        for (int y = 0; y < targetHeight; y++)
        {
            int screenY = sourceRect.Top + (int)((y + 0.5) * rectHeight / targetHeight);
            int sourceY = screenY * sourceHeight / screenHeight;
            if (sourceY < 0) sourceY = 0;
            if (sourceY >= sourceHeight) sourceY = sourceHeight - 1;
            for (int x = 0; x < targetWidth; x++)
            {
                int screenX = sourceRect.Left + (int)((x + 0.5) * rectWidth / targetWidth);
                int sourceX = screenX * sourceWidth / screenWidth;
                if (sourceX < 0) sourceX = 0;
                if (sourceX >= sourceWidth) sourceX = sourceWidth - 1;
                int sourceOffset = (sourceY * sourceWidth + sourceX) * 4;
                int targetOffset = (y * targetWidth + x) * 4;
                target[targetOffset] = source[sourceOffset];
                target[targetOffset + 1] = source[sourceOffset + 1];
                target[targetOffset + 2] = source[sourceOffset + 2];
                target[targetOffset + 3] = 255;
            }
        }
    }

    private static RECT CenterCrop(RECT bounds, int width, int height)
    {
        int availableWidth = bounds.Right - bounds.Left;
        int availableHeight = bounds.Bottom - bounds.Top;
        int cropWidth = Math.Min(width, availableWidth);
        int cropHeight = Math.Min(height, availableHeight);
        RECT crop = new RECT();
        crop.Left = bounds.Left + (availableWidth - cropWidth) / 2;
        crop.Top = bounds.Top + (availableHeight - cropHeight) / 2;
        crop.Right = crop.Left + cropWidth;
        crop.Bottom = crop.Top + cropHeight;
        return crop;
    }

    private static void CopyOffset(byte[] source, int sourceWidth, int sourceHeight, int offsetX, int offsetY, byte[] target, int targetWidth, int targetHeight)
    {
        if (source == null || target == null) return;
        for (int y = 0; y < targetHeight; y++)
        {
            int sourceY = y + offsetY;
            if (sourceY < 0 || sourceY >= sourceHeight) continue;
            for (int x = 0; x < targetWidth; x++)
            {
                int sourceX = x + offsetX;
                if (sourceX < 0 || sourceX >= sourceWidth) continue;
                int sourceOffset = (sourceY * sourceWidth + sourceX) * 4;
                int targetOffset = (y * targetWidth + x) * 4;
                target[targetOffset] = source[sourceOffset];
                target[targetOffset + 1] = source[sourceOffset + 1];
                target[targetOffset + 2] = source[sourceOffset + 2];
                target[targetOffset + 3] = 255;
            }
        }
    }

    private sealed class ThemePalette
    {
        public byte BackgroundB;
        public byte BackgroundG;
        public byte BackgroundR;
        public byte TextB;
        public byte TextG;
        public byte TextR;
        public byte MutedB;
        public byte MutedG;
        public byte MutedR;
        public byte AccentB;
        public byte AccentG;
        public byte AccentR;
    }

    private static ThemePalette PaletteFor(string theme)
    {
        ThemePalette palette = new ThemePalette();
        if (string.Equals(theme, "night", StringComparison.OrdinalIgnoreCase))
        {
            palette.BackgroundB = 0x22; palette.BackgroundG = 0x24; palette.BackgroundR = 0x20;
            palette.TextB = 0xdc; palette.TextG = 0xe5; palette.TextR = 0xe4;
            palette.MutedB = 0xa5; palette.MutedG = 0xad; palette.MutedR = 0xa5;
            palette.AccentB = 0x81; palette.AccentG = 0xa1; palette.AccentR = 0xe3;
        }
        else
        {
            palette.BackgroundB = 0xf9; palette.BackgroundG = 0xfc; palette.BackgroundR = 0xfd;
            palette.TextB = 0x2a; palette.TextG = 0x2b; palette.TextR = 0x29;
            palette.MutedB = 0x63; palette.MutedG = 0x69; palette.MutedR = 0x65;
            palette.AccentB = 0x3b; palette.AccentG = 0x54; palette.AccentR = 0xad;
        }
        return palette;
    }

    private static bool Near(byte blue, byte green, byte red, byte targetBlue, byte targetGreen, byte targetRed, int tolerance)
    {
        return Math.Abs(blue - targetBlue) <= tolerance
            && Math.Abs(green - targetGreen) <= tolerance
            && Math.Abs(red - targetRed) <= tolerance;
    }

    private sealed class AccentBarStats
    {
        public int Count;
        public int Left = -1;
        public int Top = -1;
        public int Right = -1;
        public int Bottom = -1;
        public int Width;
        public int Height;
        public int AboveText;
        public int BelowText;
        public bool Valid;
    }

    private static AccentBarStats FindAccentBar(byte[] frame, int width, int height, ThemePalette palette)
    {
        AccentBarStats stats = new AccentBarStats();
        if (frame == null || width <= 0 || height <= 0) return stats;
        int[] rowLeft = new int[height];
        int[] rowRight = new int[height];
        int[] rowLength = new int[height];
        for (int y = 0; y < height; y++)
        {
            rowLeft[y] = -1;
            rowRight[y] = -1;
            rowLength[y] = 0;
            int bestLength = 0;
            int bestLeft = -1;
            int bestRight = -1;
            int runStart = -1;
            int runLast = -1;
            int row = y * width;
            for (int x = 0; x < width; x++)
            {
                int offset = (row + x) * 4;
                bool accent = Near(frame[offset], frame[offset + 1], frame[offset + 2], palette.AccentB, palette.AccentG, palette.AccentR, 40);
                if (accent)
                {
                    if (runStart < 0) runStart = x;
                    runLast = x;
                }
                else if (runStart >= 0 && x - runLast > 2)
                {
                    int length = runLast - runStart + 1;
                    int runCenter = (runStart + runLast) / 2;
                    if (length > bestLength || (length == bestLength && Math.Abs(runCenter - width / 2) < Math.Abs((bestLeft + bestRight) / 2 - width / 2)))
                    {
                        bestLength = length;
                        bestLeft = runStart;
                        bestRight = runLast;
                    }
                    runStart = -1;
                    runLast = -1;
                }
            }
            if (runStart >= 0)
            {
                int length = runLast - runStart + 1;
                int runCenter = (runStart + runLast) / 2;
                if (length > bestLength || (length == bestLength && Math.Abs(runCenter - width / 2) < Math.Abs((bestLeft + bestRight) / 2 - width / 2)))
                {
                    bestLength = length;
                    bestLeft = runStart;
                    bestRight = runLast;
                }
            }
            int centerLimit = Math.Max(80, width / 5);
            if (bestLength >= 8 && Math.Abs((bestLeft + bestRight) / 2 - width / 2) <= centerLimit)
            {
                rowLeft[y] = bestLeft;
                rowRight[y] = bestRight;
                rowLength[y] = bestLength;
            }
        }
        int barRow = -1;
        int barLength = 0;
        for (int y = 0; y < height; y++)
        {
            if (rowLength[y] > barLength)
            {
                barLength = rowLength[y];
                barRow = y;
            }
        }
        if (barRow < 0 || barLength < 12) return stats;
        int barLeft = rowLeft[barRow];
        int barRight = rowRight[barRow];
        int barTop = barRow;
        int barBottom = barRow;
        int runCount = rowLength[barRow];
        for (int y = Math.Max(0, barRow - 4); y <= Math.Min(height - 1, barRow + 4); y++)
        {
            if (y == barRow || rowLength[y] < 8) continue;
            int overlap = Math.Min(barRight, rowRight[y]) - Math.Max(barLeft, rowLeft[y]) + 1;
            if (overlap < barLength / 2) continue;
            barLeft = Math.Min(barLeft, rowLeft[y]);
            barRight = Math.Max(barRight, rowRight[y]);
            barTop = Math.Min(barTop, y);
            barBottom = Math.Max(barBottom, y);
            runCount += rowLength[y];
        }
        stats.Count = runCount;
        stats.Left = barLeft;
        stats.Top = barTop;
        stats.Right = barRight;
        stats.Bottom = barBottom;
        stats.Width = barRight - barLeft + 1;
        stats.Height = barBottom - barTop + 1;
        int centerX = (barLeft + barRight) / 2;
        int aboveTop = Math.Max(0, barTop - 160);
        int belowBottom = Math.Min(height, barBottom + 140);
        int bandLeft = Math.Max(0, centerX - 180);
        int bandRight = Math.Min(width, centerX + 180);
        for (int y = aboveTop; y < barTop; y++)
        {
            int row = y * width;
            for (int x = bandLeft; x < bandRight; x++)
            {
                int offset = (row + x) * 4;
                if (Near(frame[offset], frame[offset + 1], frame[offset + 2], palette.TextB, palette.TextG, palette.TextR, 48)
                    || Near(frame[offset], frame[offset + 1], frame[offset + 2], palette.MutedB, palette.MutedG, palette.MutedR, 48)) stats.AboveText++;
            }
        }
        for (int y = barBottom + 1; y < belowBottom; y++)
        {
            int row = y * width;
            for (int x = bandLeft; x < bandRight; x++)
            {
                int offset = (row + x) * 4;
                if (Near(frame[offset], frame[offset + 1], frame[offset + 2], palette.TextB, palette.TextG, palette.TextR, 48)
                    || Near(frame[offset], frame[offset + 1], frame[offset + 2], palette.MutedB, palette.MutedG, palette.MutedR, 48)) stats.BelowText++;
            }
        }
        stats.Valid = stats.Count >= 20
            && stats.Width >= 12
            && stats.Height <= 8
            && stats.Width >= stats.Height * 3
            && Math.Abs(centerX - width / 2) <= Math.Max(60, width / 6)
            && stats.Top >= height / 8
            && stats.Bottom <= height * 7 / 8
            && stats.AboveText >= 8
            && stats.BelowText >= 8;
        return stats;
    }

    // The native control replaces the initial line with a rotating arc in
    // the same accent area. Never use the arc alone to claim first feedback.
    // Keep watching the original lettering on BOTH sides at its exact position.
    private static bool RetainsHint(byte[] initial, byte[] frame, int width, int height, AccentBarStats bar, ThemePalette palette)
    {
        if (bar == null || !bar.Valid) return false;
        int cx = (bar.Left + bar.Right) / 2;
        int cy = (bar.Top + bar.Bottom) / 2;
        int radius = Math.Max(2, (bar.Width * 8 + 27) / 28 + 1);
        int above = 0, below = 0, accent = 0;
        for (int y = Math.Max(0, bar.Top - 160); y < Math.Min(height, bar.Bottom + 140); y++)
        {
            for (int x = Math.Max(0, cx - 180); x < Math.Min(width, cx + 180); x++)
            {
                int i = (y * width + x) * 4;
                if (Math.Abs(y - cy) <= radius && x >= bar.Left - 1 && x <= bar.Right + 1)
                {
                    if (Near(frame[i], frame[i + 1], frame[i + 2], palette.AccentB, palette.AccentG, palette.AccentR, 40)) accent++;
                    continue;
                }
                if (!Near(initial[i], initial[i + 1], initial[i + 2], palette.TextB, palette.TextG, palette.TextR, 48) &&
                    !Near(initial[i], initial[i + 1], initial[i + 2], palette.MutedB, palette.MutedG, palette.MutedR, 48)) continue;
                if (initial[i] != frame[i] || initial[i + 1] != frame[i + 1] || initial[i + 2] != frame[i + 2]) return false;
                if (y < bar.Top) above++;
                if (y > bar.Bottom) below++;
            }
        }
        return accent >= 20 && above >= 8 && below >= 8;
    }

    private static bool PaletteContent(byte[] frame, int width, int height, ThemePalette palette, double edgeFraction, bool requireAccent, out double backgroundFraction, out double textFraction, out double accentFraction)
    {
        backgroundFraction = 0.0;
        textFraction = 0.0;
        accentFraction = 0.0;
        if (frame == null || width <= 0 || height <= 0) return false;
        int count = width * height;
        int background = 0;
        int text = 0;
        int accent = 0;
        for (int index = 0; index < count; index++)
        {
            int offset = index * 4;
            byte blue = frame[offset];
            byte green = frame[offset + 1];
            byte red = frame[offset + 2];
            if (Near(blue, green, red, palette.BackgroundB, palette.BackgroundG, palette.BackgroundR, 18)) background++;
            if (Near(blue, green, red, palette.TextB, palette.TextG, palette.TextR, 48)
                || Near(blue, green, red, palette.MutedB, palette.MutedG, palette.MutedR, 48)) text++;
            if (Near(blue, green, red, palette.AccentB, palette.AccentG, palette.AccentR, 40)) accent++;
        }
        backgroundFraction = background / (double)count;
        textFraction = text / (double)count;
        accentFraction = accent / (double)count;
        return backgroundFraction >= 0.55
            && textFraction >= 0.003
            && (!requireAccent || accentFraction >= 0.0001)
            && edgeFraction >= 0.0025;
    }

    private static bool ContentLooksLikeInkstone(byte[] frame, int width, int height, string expectedTheme, double edgeFraction, bool requireAccent, out double backgroundFraction, out double textFraction, out double accentFraction, out string themeUsed)
    {
        backgroundFraction = 0.0;
        textFraction = 0.0;
        accentFraction = 0.0;
        themeUsed = string.IsNullOrEmpty(expectedTheme) ? "" : expectedTheme;
        if (!string.IsNullOrEmpty(expectedTheme))
        {
            ThemePalette palette = PaletteFor(expectedTheme);
            return PaletteContent(frame, width, height, palette, edgeFraction, requireAccent, out backgroundFraction, out textFraction, out accentFraction);
        }
        ThemePalette paper = PaletteFor("paper");
        ThemePalette night = PaletteFor("night");
        double paperBackground, paperText, paperAccent;
        double nightBackground, nightText, nightAccent;
        bool paperValid = PaletteContent(frame, width, height, paper, edgeFraction, requireAccent, out paperBackground, out paperText, out paperAccent);
        bool nightValid = PaletteContent(frame, width, height, night, edgeFraction, requireAccent, out nightBackground, out nightText, out nightAccent);
        if (paperValid || nightValid)
        {
            if (paperValid && (!nightValid || paperBackground + paperText >= nightBackground + nightText))
            {
                backgroundFraction = paperBackground;
                textFraction = paperText;
                accentFraction = paperAccent;
                themeUsed = "paper";
            }
            else
            {
                backgroundFraction = nightBackground;
                textFraction = nightText;
                accentFraction = nightAccent;
                themeUsed = "night";
            }
            return true;
        }
        if (paperBackground >= nightBackground)
        {
            backgroundFraction = paperBackground;
            textFraction = paperText;
            accentFraction = paperAccent;
            themeUsed = "paper";
        }
        else
        {
            backgroundFraction = nightBackground;
            textFraction = nightText;
            accentFraction = nightAccent;
            themeUsed = "night";
        }
        return false;
    }

    private static bool IsAppForeground(IntPtr window, int processId)
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return false;
        int owner;
        GetWindowThreadProcessId(foreground, out owner);
        if (owner != processId) return false;
        return foreground == window || GetAncestor(foreground, GA_ROOT) == window;
    }

    private static int CountOwnedPoints(IntPtr window, int processId, RECT sampleBounds)
    {
        int width = sampleBounds.Right - sampleBounds.Left;
        int height = sampleBounds.Bottom - sampleBounds.Top;
        if (width <= 0 || height <= 0) return 0;
        POINT[] points = new POINT[]
        {
            new POINT(sampleBounds.Left + width / 2, sampleBounds.Top + height / 2),
            new POINT(sampleBounds.Left + width / 5, sampleBounds.Top + height / 5),
            new POINT(sampleBounds.Left + width * 4 / 5, sampleBounds.Top + height / 5),
            new POINT(sampleBounds.Left + width / 5, sampleBounds.Top + height * 4 / 5),
            new POINT(sampleBounds.Left + width * 4 / 5, sampleBounds.Top + height * 4 / 5)
        };
        int owned = 0;
        foreach (POINT point in points)
        {
            IntPtr hit = WindowFromPoint(point);
            if (hit == IntPtr.Zero) continue;
            IntPtr root = GetAncestor(hit, GA_ROOT);
            int owner;
            GetWindowThreadProcessId(root, out owner);
            if (owner == processId && root == window) owned++;
        }
        return owned;
    }

    private static string QuoteArgument(string value)
    {
        if (value == null) return "\"\"";
        if (value.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
        StringBuilder result = new StringBuilder();
        result.Append('"');
        int backslashes = 0;
        foreach (char character in value)
        {
            if (character == '\\')
            {
                backslashes++;
            }
            else if (character == '"')
            {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0) result.Append('\\', backslashes);
                result.Append(character);
                backslashes = 0;
            }
        }
        if (backslashes > 0) result.Append('\\', backslashes * 2);
        result.Append('"');
        return result.ToString();
    }

    private static string BuildArguments(string[] arguments)
    {
        if (arguments == null || arguments.Length == 0) return "";
        StringBuilder result = new StringBuilder();
        foreach (string argument in arguments)
        {
            if (result.Length > 0) result.Append(' ');
            result.Append(QuoteArgument(argument));
        }
        return result.ToString();
    }

    private static void ApplyEnvironment(ProcessStartInfo info, string[] keys, string[] values)
    {
        string[] forbidden = new string[]
        {
            "INKSTONE_LEGACY_SNAPSHOT",
            "INKSTONE_STARTUP_MODE",
            "INKSTONE_STARTUP_TRACE",
            "INKSTONE_STARTUP_ACTIVATE_AFTER_REVEAL",
            "INKSTONE_QA_ROOT",
            "INKSTONE_QA_PORT",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
            "WEBVIEW2_USER_DATA_FOLDER",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER"
        };
        foreach (string name in forbidden)
        {
            if (info.EnvironmentVariables.ContainsKey(name)) info.EnvironmentVariables.Remove(name);
        }
        if (keys == null || values == null) return;
        int count = Math.Min(keys.Length, values.Length);
        for (int index = 0; index < count; index++)
        {
            info.EnvironmentVariables[keys[index]] = values[index];
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out int code);

    // Keep the exact handle from the launch API, even if UI Automation stalls.
    private sealed class Launched : IDisposable
    {
        internal readonly Dictionary<string, int> EarlyOverlays = new Dictionary<string, int>();
        internal readonly Dictionary<string, int> MainOverlays = new Dictionary<string, int>();
        readonly Process managed;
        readonly IntPtr handle;
        readonly long created;
        readonly string path;
        readonly object gate = new object();
        Timer watchdog;
        bool disposed;
        public readonly int Id;
        public bool WatchdogExpired;
        public Launched(IntPtr handle, Process managed, string executable)
        {
            this.handle = handle;
            this.managed = managed;
            this.path = Path.GetFullPath(executable);
            this.Id = (int)GetProcessId(handle);
            this.created = Created();
        }
        long Created()
        {
            long start, exit, kernel, user;
            return GetProcessTimes(handle, out start, out exit, out kernel, out user) ? start : 0;
        }
        public string Image()
        {
            StringBuilder name = new StringBuilder(32768);
            int size = name.Capacity;
            return QueryFullProcessImageNameW(handle, 0, name, ref size) && size > 0 ? name.ToString(0, size) : null;
        }
        public bool HasExited { get { return WaitForSingleObject(handle, 0) == 0; } }
        public int ExitCode
        {
            get { int code; return HasExited && GetExitCodeProcess(handle, out code) ? code : -1; }
        }
        public bool Verified()
        {
            return Id > 0 && created > 0 && Created() == created && GetProcessId(handle) == (uint)Id
                && string.Equals(Image(), path, StringComparison.OrdinalIgnoreCase)
                && WaitForSingleObject(handle, 0) == 258;
        }
        public bool Owns(IntPtr window)
        {
            int owner;
            return window != IntPtr.Zero && GetWindowThreadProcessId(window, out owner) != 0 && owner == Id && Verified();
        }
        public void Arm(int milliseconds)
        {
            watchdog = new Timer(delegate(object unused) {
                lock (gate)
                {
                    if (disposed || HasExited) return;
                    WatchdogExpired = true;
                    Stop();
                }
            }, null, milliseconds, Timeout.Infinite);
        }
        public bool Stop()
        {
            lock (gate)
            {
                if (disposed) return false;
                if (HasExited) return true;
                return Verified() && TerminateProcess(handle, 1) && WaitForSingleObject(handle, 2000) == 0;
            }
        }
        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
                if (watchdog != null) watchdog.Dispose();
                if (managed != null) managed.Dispose();
                else if (handle != IntPtr.Zero) CloseHandle(handle);
            }
        }
    }

    private static Launched LaunchProcess(string executable, string[] arguments, string workingDirectory, string[] keys, string[] values)
    {
        ProcessStartInfo info = new ProcessStartInfo();
        info.FileName = executable;
        info.Arguments = BuildArguments(arguments);
        info.WorkingDirectory = workingDirectory;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        ApplyEnvironment(info, keys, values);
        Process child = Process.Start(info);
        return child == null ? null : new Launched(child.Handle, child, executable);
    }

    private static Launched LaunchShell(string executable, string[] appArguments, string workingDirectory, string[] keys, string[] values)
    {
        int count = Math.Min(keys == null ? 0 : keys.Length, values == null ? 0 : values.Length);
        for (int index = 0; index < count; index++)
        {
            Environment.SetEnvironmentVariable(keys[index], values[index]);
        }
        try
        {
            SHELLEXECUTEINFO info = new SHELLEXECUTEINFO();
            info.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
            info.fMask = SEE_MASK_NOCLOSEPROCESS | 0x00000100;
            info.lpVerb = "open";
            info.lpFile = executable;
            info.lpParameters = BuildArguments(appArguments);
            info.lpDirectory = workingDirectory;
            info.nShow = 1;
            if (!ShellExecuteEx(ref info)) throw new InvalidOperationException("ShellExecuteEx failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture));
            if (info.hProcess == IntPtr.Zero) throw new InvalidOperationException("Missing ShellExecuteEx process handle.");
            return new Launched(info.hProcess, null, executable);
        }
        finally
        {
            for (int index = 0; index < count; index++)
            {
                Environment.SetEnvironmentVariable(keys[index], null);
            }
        }
    }

    private static void WriteStatus(string path, string phase, int processId, Stopwatch watch, bool verified)
    {
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            string json = "{\"phase\":\"" + phase + "\",\"pid\":" + processId.ToString(CultureInfo.InvariantCulture) + ",\"verified\":" + (verified ? "true" : "false") + ",\"t\":" + Now(watch).ToString(CultureInfo.InvariantCulture) + "}";
            File.WriteAllText(path, json, new UTF8Encoding(false));
        }
        catch
        {
        }
    }

    private static void WriteBmp(string path, int width, int height, byte[] bgra)
    {
        int rowBytes = width * 4;
        int imageSize = rowBytes * height;
        using (FileStream stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read))
        using (BinaryWriter writer = new BinaryWriter(stream))
        {
            writer.Write((ushort)0x4D42);
            writer.Write(14 + 40 + imageSize);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write(14 + 40);
            writer.Write(40);
            writer.Write(width);
            writer.Write(height);
            writer.Write((ushort)1);
            writer.Write((ushort)32);
            writer.Write(0);
            writer.Write(imageSize);
            writer.Write(2835);
            writer.Write(2835);
            writer.Write(0);
            writer.Write(0);
            for (int row = height - 1; row >= 0; row--)
            {
                writer.Write(bgra, row * rowBytes, rowBytes);
            }
        }
    }

    private static void AddEvidence(List<object> evidence, string kind, string path, double milliseconds)
    {
        if (string.IsNullOrEmpty(path)) return;
        evidence.Add(Extra("kind", kind, "file", path, "ms", milliseconds));
    }

    private static void SaveSample(List<object> evidence, string directory, string name, int width, int height, byte[] pixels, double milliseconds)
    {
        if (string.IsNullOrEmpty(directory) || pixels == null) return;
        try
        {
            Directory.CreateDirectory(directory);
            string path = Path.Combine(directory, name);
            WriteBmp(path, width, height, pixels);
            AddEvidence(evidence, name, path, milliseconds);
        }
        catch
        {
        }
    }

    private static bool MatchesFixture(AutomationElement editor, string file, out bool writable)
    {
        writable = false;
        if (editor == null || editor.Current.IsOffscreen || !editor.Current.IsEnabled) return false;
        object text, value;
        bool hasText = editor.TryGetCurrentPattern(TextPattern.Pattern, out text);
        bool hasValue = editor.TryGetCurrentPattern(ValuePattern.Pattern, out value);
        string actual = EditorText(editor);
        if (string.IsNullOrEmpty(actual)) return false;
        string compact = actual.Replace("\r", "").Replace("\n", "").Replace(" ", "");
        bool matches = Path.GetExtension(file).Equals(".md", StringComparison.OrdinalIgnoreCase)
            ? compact.TrimStart('#').StartsWith("\u542f\u52a8\u6d4b\u901f\u6837\u672c\u58a8\u9875\u628a\u6587\u5b57\u7559\u5728\u672c\u5730\uff0c\u4e5f\u628a\u7b49\u5f85\u7559\u5728\u542f\u52a8\u8def\u5f84\u4e0a\u3002", StringComparison.Ordinal)
            : compact.StartsWith("\u542f\u52a8\u6d4b\u901f\u6837\u672c\u8fd9\u662f\u4e00\u6bb5\u7528\u4e8e\u542f\u52a8\u6027\u80fd\u6d4b\u8bd5\u7684\u5c0f\u578b\u7eaf\u6587\u672c\u6587\u7a3f\u3002", StringComparison.Ordinal) ||
              compact.StartsWith("Startupbenchmarkline:readabletextforthelargedocumentfixture.", StringComparison.Ordinal);
        if (!matches) return false;
        if (hasValue) writable = !((ValuePattern)value).Current.IsReadOnly;
        else if (hasText)
        {
            object readOnly = ((TextPattern)text).DocumentRange.GetAttributeValue(TextPattern.IsReadOnlyAttribute);
            writable = readOnly is bool && !(bool)readOnly;
        }
        return true;
    }

    private static AutomationElement FindEditor(IntPtr window)
    {
        AutomationElement root = AutomationElement.FromHandle(window);
        if (root == null) return null;
        Condition byName = new OrCondition(
            new PropertyCondition(AutomationElement.NameProperty, "\u6587\u7a3f\u7f16\u8f91\u5668"),
            new PropertyCondition(AutomationElement.NameProperty, "\u7eaf\u6587\u672c\u7f16\u8f91\u5668"),
            new PropertyCondition(AutomationElement.NameProperty, "Markdown \u6e90\u7801"),
            new PropertyCondition(AutomationElement.NameProperty, "Document editor"),
            new PropertyCondition(AutomationElement.NameProperty, "Plain text editor"),
            new PropertyCondition(AutomationElement.NameProperty, "Markdown source"));
        AutomationElement found = root.FindFirst(TreeScope.Descendants, byName);
        if (found != null) return found;
        PropertyCondition byType = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
        return root.FindFirst(TreeScope.Descendants, byType);
    }

    private static AutomationElement FindByName(IntPtr window, string name)
    {
        AutomationElement root = AutomationElement.FromHandle(window);
        if (root == null) return null;
        PropertyCondition condition = new PropertyCondition(AutomationElement.NameProperty, name);
        return root.FindFirst(TreeScope.Descendants, condition);
    }

    private static bool ElementRectangle(AutomationElement element, out RECT rectangle)
    {
        rectangle = new RECT();
        if (element == null) return false;
        try
        {
            System.Windows.Rect value = element.Current.BoundingRectangle;
            if (value.IsEmpty || value.Width < 40 || value.Height < 40) return false;
            rectangle.Left = (int)Math.Round(value.X);
            rectangle.Top = (int)Math.Round(value.Y);
            rectangle.Right = (int)Math.Round(value.X + value.Width);
            rectangle.Bottom = (int)Math.Round(value.Y + value.Height);
            return rectangle.Right > rectangle.Left && rectangle.Bottom > rectangle.Top;
        }
        catch
        {
            return false;
        }
    }

    private static bool ModifierHeld()
    {
        return (GetAsyncKeyState(0x10) & 0x8000) != 0
            || (GetAsyncKeyState(0x11) & 0x8000) != 0
            || (GetAsyncKeyState(0x12) & 0x8000) != 0
            || (GetAsyncKeyState(0x5b) & 0x8000) != 0
            || (GetAsyncKeyState(0x5c) & 0x8000) != 0
            || (GetAsyncKeyState(0x5a) & 0x8000) != 0;
    }

    private static INPUT Scan(ushort scanCode, bool keyUp)
    {
        INPUT input = new INPUT();
        input.type = 1;
        input.data.keyboard.wScan = scanCode;
        input.data.keyboard.dwFlags = KEYEVENTF_SCANCODE | (keyUp ? KEYEVENTF_KEYUP : 0);
        return input;
    }

    private static bool SendAsciiZThree()
    {
        int size = Marshal.SizeOf(typeof(INPUT));
        INPUT[] inputs = new INPUT[6];
        for (int index = 0; index < 3; index++)
        {
            INPUT down = new INPUT();
            down.type = 1;
            down.data.keyboard.wScan = 'z';
            down.data.keyboard.dwFlags = 0x0004; // KEYEVENTF_UNICODE
            inputs[index * 2] = down;
            INPUT up = new INPUT();
            up.type = 1;
            up.data.keyboard.wScan = 'z';
            up.data.keyboard.dwFlags = 0x0004 | KEYEVENTF_KEYUP;
            inputs[index * 2 + 1] = up;
        }
        return SendInput((uint)inputs.Length, inputs, size) == (uint)inputs.Length;
    }

    private static bool SendControlZ()
    {
        INPUT[] keys = { Scan(0x1D, false), Scan(0x2C, false), Scan(0x2C, true), Scan(0x1D, true) };
        return SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(INPUT))) == (uint)keys.Length;
    }

    private static bool EditorFocused(IntPtr window, int processId, AutomationElement editor, out string focusedName, out string focusedType)
    {
        focusedName = "";
        focusedType = "";
        if (editor == null || !IsAppForeground(window, processId) || ModifierHeld()) return false;
        try
        {
            AutomationElement focused = AutomationElement.FocusedElement;
            if (focused == null) return false;
            if (!Automation.Compare(focused, editor)) return false;
            focusedName = editor.Current.Name;
            focusedType = editor.Current.ControlType.ProgrammaticName;
            return true;
        }
        catch
        {
        }
        return false;
    }

    private static string EditorText(AutomationElement editor)
    {
        object pattern;
        if (editor.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            return ((TextPattern)pattern).DocumentRange.GetText(8192);
        if (editor.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            return ((ValuePattern)pattern).Current.Value;
        return null;
    }

    private static bool CloseApplication(Launched process, IntPtr window, Stopwatch watch, double baseline, List<object> events)
    {
        if (process == null || process.HasExited) return false;
        bool exited = false;
        AddEvent(events, "closing", watch, baseline, null);
        bool requested = process.Owns(window) && PostMessage(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        double deadline = Now(watch) + CLOSE_TIMEOUT_MS;
        while (Now(watch) < deadline)
        {
            try { if (process.HasExited) { exited = true; break; } } catch { exited = true; break; }
            Thread.Sleep(5);
        }
        if (!exited)
        {
            AddEvent(events, "force-kill", watch, baseline, null);
            if (!process.Stop()) throw new InvalidOperationException("Unable to confirm shutdown on the original process handle.");
        }
        AddEvent(events, "closed", watch, baseline, Extra("exitCode", SafeExitCode(process), "requested", requested));
        return requested && exited && !process.WatchdogExpired && SafeExitCode(process) == 0;
    }

    private static int SafeExitCode(Launched process)
    {
        try { return process.HasExited ? process.ExitCode : -1; } catch { return -1; }
    }

    public static Dictionary<string, object> AnalyzeFrame(string path, string expectedTheme)
    {
        Dictionary<string, object> result = new Dictionary<string, object>();
        try
        {
            using (Bitmap source = new Bitmap(path))
            {
                int width = Math.Min(CONTENT_WIDTH, source.Width);
                int height = Math.Min(CONTENT_HEIGHT, source.Height);
                int left = (source.Width - width) / 2;
                int top = (source.Height - height) / 2;
                using (Bitmap cropped = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                {
                    using (Graphics graphics = Graphics.FromImage(cropped))
                    {
                        graphics.DrawImage(source, new Rectangle(0, 0, width, height), new Rectangle(left, top, width, height), GraphicsUnit.Pixel);
                    }
                    BitmapData data = cropped.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                    byte[] frame = new byte[width * height * 4];
                    try
                    {
                        for (int y = 0; y < height; y++)
                        {
                            Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), frame, y * width * 4, width * 4);
                        }
                    }
                    finally
                    {
                        cropped.UnlockBits(data);
                    }
                    FrameAnalyzer analyzer = new FrameAnalyzer(width, height);
                    FrameStats stats;
                    analyzer.Analyze(frame, null, null, out stats);
                    double backgroundFraction;
                    double textFraction;
                    double accentFraction;
                    string themeUsed;
                    bool looksLike = ContentLooksLikeInkstone(frame, width, height, expectedTheme, stats.EdgeFraction, true, out backgroundFraction, out textFraction, out accentFraction, out themeUsed);
                    AccentBarStats accent = FindAccentBar(frame, width, height, PaletteFor(string.IsNullOrEmpty(themeUsed) ? "paper" : themeUsed));
                    result["ok"] = true;
                    result["width"] = width;
                    result["height"] = height;
                    result["edge"] = Math.Round(stats.EdgeFraction, 4);
                    result["background"] = Math.Round(backgroundFraction, 4);
                    result["text"] = Math.Round(textFraction, 4);
                    result["accent"] = Math.Round(accentFraction, 5);
                    result["theme"] = themeUsed;
                    result["looksLikeInkstone"] = looksLike;
                    result["accentBar"] = accent.Count;
                    result["accentBarWidth"] = accent.Width;
                    result["accentBarHeight"] = accent.Height;
                    result["accentAboveText"] = accent.AboveText;
                    result["accentBelowText"] = accent.BelowText;
                    result["accentBarValid"] = accent.Valid;
                }
            }
        }
        catch (Exception exception)
        {
            result["ok"] = false;
            result["error"] = exception.ToString();
        }
        return result;
    }

    public static void CheckSampling()
    {
        // Entirely in memory. The center of a large main window must crop to
        // the original desktop pixels. A smaller hint uses the same scaling
        // whether the source bitmap has a wide or narrow stride.
        const int w = 640, h = 360, stride = 1024;
        RECT wide = new RECT { Left = -400, Top = -140, Right = 1040, Bottom = 500 };
        RECT center = CenterCrop(wide, w, h);
        if (center.Left != 0 || center.Top != 0 || center.Right != w || center.Bottom != h) throw new Exception("Wrong main crop");
        if (Overlaps(center, new RECT { Left = 240, Top = 150, Right = 240, Bottom = 151 }) ||
            Overlaps(center, new RECT { Left = w, Top = 150, Right = w + 1, Bottom = 151 }) ||
            !Overlaps(center, new RECT { Left = w - 1, Top = 150, Right = w, Bottom = 151 }))
            throw new Exception("Zero-sized window or one-pixel occlusion classified incorrectly");
        if (!ZeroOpacity(0x80000, true, 2, 0) || ZeroOpacity(0x80000, false, 2, 0) ||
            ZeroOpacity(0x20, true, 2, 0) || ZeroOpacity(0x80000, true, 1, 0) || ZeroOpacity(0x80000, true, 2, 1) ||
            ProvenClear("intersecting") || ProvenClear("unknown-region") || ProvenClear("unknown-cloak") || ProvenClear(null))
            throw new Exception("Overlay evidence must fail closed");
        IntPtr testRegion = CreateRectRgn(10, 10, 40, 40);
        try
        {
            RECT offset = new RECT { Left = -10, Top = -10, Right = 640, Bottom = 360 };
            if (testRegion == IntPtr.Zero || RegionOverlap(testRegion, offset, new RECT { Left = 30, Right = 31, Bottom = 1 }) != 1 ||
                RegionOverlap(testRegion, offset, new RECT { Left = 29, Right = 31, Bottom = 1 }) != 2)
                throw new Exception("Region test lost a one-pixel intersection");
        }
        finally { if (testRegion != IntPtr.Zero) DeleteObject(testRegion); }
        byte[] reference = new byte[stride * h * 4];
        byte[] live = new byte[w * h * 4];
        for (int y = 0; y < 250; y++) for (int x = 0; x < 440; x++)
            reference[(y * stride + x + 50) * 4] = live[(y * w + x) * 4] = (byte)(x + y * 7);
        byte[] a = new byte[live.Length], b = new byte[live.Length];
        CropScaled(reference, stride, h, new RECT { Left = 50, Right = 490, Bottom = 250 }, stride, h, a, w, h);
        CropScaled(live, w, h, new RECT { Right = 440, Bottom = 250 }, w, h, b, w, h);
        for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) throw new Exception("Mismatched hint baseline");
        foreach (string theme in new string[] { "paper", "night" })
        {
            ThemePalette p = PaletteFor(theme);
            Action<int,int,bool> pixel = delegate(int x, int y, bool accent) {
                int i = (y * w + x) * 4;
                a[i] = accent ? p.AccentB : p.TextB;
                a[i+1] = accent ? p.AccentG : p.TextG;
                a[i+2] = accent ? p.AccentR : p.TextR;
            };
            for (int i = 0; i < a.Length; i += 4) { a[i] = p.BackgroundB; a[i+1] = p.BackgroundG; a[i+2] = p.BackgroundR; }
            for (int x = 305; x < 335; x++) { pixel(x, 150, false); pixel(x, 210, false); }
            Buffer.BlockCopy(a, 0, b, 0, a.Length);
            for (int x = 306; x < 334; x++) { pixel(x, 179, true); pixel(x, 180, true); }
            AccentBarStats bar = FindAccentBar(a, w, h, p);
            if (!bar.Valid || RetainsHint(a, b, w, h, bar, p)) throw new Exception("Missing accent not detected");
            byte[] first = (byte[])a.Clone();
            Buffer.BlockCopy(b, 0, a, 0, b.Length);
            for (int y = -7; y <= 7; y++) for (int x = -7; x <= 7; x++)
                if (x*x+y*y >= 25 && x*x+y*y <= 45 && (x < 0 || y > 0)) pixel(320 + x, 180 + y, true);
            if (!RetainsHint(first, a, w, h, bar, p)) throw new Exception("Spinner lost lettering");
            a[(210 * w + 312) * 4] = p.BackgroundB;
            if (RetainsHint(first, a, w, h, bar, p)) throw new Exception("Lost text went undetected");
        }
    }

    public static Dictionary<string, object> CaptureSelfTest()
    {
        Dictionary<string, object> result = new Dictionary<string, object>();
        ScreenSampler sampler = null;
        try
        {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            sampler = new ScreenSampler(64, 48);
            RECT screen = new RECT();
            screen.Left = 0;
            screen.Top = 0;
            screen.Right = GetSystemMetrics(SM_CXSCREEN);
            screen.Bottom = GetSystemMetrics(SM_CYSCREEN);
            byte[] pixels = new byte[64 * 48 * 4];
            bool captured = sampler.Capture(screen, pixels);
            result["ok"] = captured;
            result["width"] = 64;
            result["height"] = 48;
            result["screenWidth"] = screen.Right;
            result["screenHeight"] = screen.Bottom;
            result["bytes"] = pixels.Length;
            result["inputSize"] = Marshal.SizeOf(typeof(INPUT));
            result["keyboardSize"] = Marshal.SizeOf(typeof(KEYBDINPUT));
            result["mouseSize"] = Marshal.SizeOf(typeof(MOUSEINPUT));
            result["shellInfoSize"] = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
            try
            {
                using (Process self = Process.GetCurrentProcess()) result["selfPath"] = self.MainModule.FileName;
            }
            catch (Exception pathError)
            {
                result["selfPathError"] = pathError.Message;
            }
            RECT center = CenterCrop(screen, CONTENT_WIDTH, CONTENT_HEIGHT);
            ScreenSampler nativeSampler = new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
            ScreenSampler scaledSampler = new ScreenSampler(SAMPLE_WIDTH, SAMPLE_HEIGHT);
            try
            {
                byte[] nativePixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
                byte[] scaledPixels = new byte[SAMPLE_WIDTH * SAMPLE_HEIGHT * 4];
                Stopwatch timer = Stopwatch.StartNew();
                for (int index = 0; index < 10; index++) nativeSampler.Capture(center, nativePixels);
                result["nativeAvgMs"] = Math.Round(timer.Elapsed.TotalMilliseconds / 10.0, 3);
                timer.Restart();
                for (int index = 0; index < 10; index++) scaledSampler.Capture(screen, scaledPixels);
                result["scaledAvgMs"] = Math.Round(timer.Elapsed.TotalMilliseconds / 10.0, 3);
            }
            finally
            {
                nativeSampler.Dispose();
                scaledSampler.Dispose();
            }
        }
        catch (Exception exception)
        {
            result["ok"] = false;
            result["error"] = exception.ToString();
        }
        finally
        {
            if (sampler != null) sampler.Dispose();
        }
        return result;
    }

    public static Dictionary<string, object> Run(
        string executable,
        string[] appArguments,
        string workingDirectory,
        string[] environmentKeys,
        string[] environmentValues,
        string mode,
        string evidenceDirectory,
        string runLabel,
        string preferredWindowClass,
        string earlyWindowClass,
        int earlyWaitMs,
        string expectedTheme,
        int timeoutMs,
        int visibleTimeoutMs,
        int settleMs,
        bool typing,
        bool captureEvidence,
        bool exclusiveDesktop,
        string shellLinkPath,
        string statusPath)
    {
        Stopwatch watch = Stopwatch.StartNew();
        List<object> events = new List<object>();
        List<object> evidence = new List<object>();
        Dictionary<string, object> metrics = new Dictionary<string, object>();
        Dictionary<string, object> result = new Dictionary<string, object>();
        Launched process = null;
        IntPtr window = IntPtr.Zero;
        double baseline = 0.0;
        int processId = 0;
        bool processVerified = false;
        string status = "error";
        string error = "";
        string processName = Path.GetFileNameWithoutExtension(executable);
        bool physicalClick = false;
        bool capture = captureEvidence && !string.IsNullOrEmpty(evidenceDirectory);
        ScreenSampler launchSampler = null;
        ScreenSampler earlySampler = null;
        ScreenSampler mainSampler = null;

        timeBeginPeriod(1);
        try
        {
            if ((typing || captureEvidence) && !exclusiveDesktop) throw new InvalidOperationException("Keys and image files require a dedicated test desktop.");
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            metrics["pid"] = 0;
            metrics["screenWidth"] = GetSystemMetrics(SM_CXSCREEN);
            metrics["screenHeight"] = GetSystemMetrics(SM_CYSCREEN);
            result["probe"] = "startup-visual/1";
            result["mode"] = mode;
            result["physicalClick"] = physicalClick;
            result["launchPath"] = mode == "shell" ? "ShellExecuteEx(official exe)" : "Process.Start";
            result["processName"] = processName;

            byte[] launchBaseline = null;
            // Keep the pre-launch reference in memory only. Padding accommodates
            // taskbar insets and differing frame borders without changing scale.
            RECT display = new RECT { Right = GetSystemMetrics(SM_CXSCREEN), Bottom = GetSystemMetrics(SM_CYSCREEN) };
            RECT reference = CenterCrop(display, CONTENT_WIDTH + 384, CONTENT_HEIGHT + 384);
            int rw = reference.Right - reference.Left, rh = reference.Bottom - reference.Top;
            mainSampler = new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
            if (!string.IsNullOrEmpty(earlyWindowClass)) earlySampler = new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
            launchSampler = new ScreenSampler(rw, rh);
            launchBaseline = new byte[rw * rh * 4];
            bool referenceReady = launchSampler.Capture(reference, launchBaseline);
            Func<RECT, byte[], bool> baselineFor = delegate(RECT roi, byte[] destination) {
                if (!referenceReady || roi.Left < reference.Left || roi.Right > reference.Right ||
                    roi.Top < reference.Top || roi.Bottom > reference.Bottom) return false;
                roi.Left -= reference.Left;
                roi.Right -= reference.Left;
                roi.Top -= reference.Top;
                roi.Bottom -= reference.Top;
                CropScaled(launchBaseline, rw, rh, roi, rw, rh, destination, CONTENT_WIDTH, CONTENT_HEIGHT);
                return true;
            };

            WriteStatus(statusPath, "launch", 0, watch, false);
            baseline = Now(watch);
            metrics["baselineT"] = baseline;
            AddEvent(events, "launch", watch, baseline, Extra("mode", mode, "run", runLabel));

            Launched started;
            if (string.Equals(mode, "shell", StringComparison.OrdinalIgnoreCase))
            {
                started = LaunchShell(executable, appArguments, workingDirectory, environmentKeys, environmentValues);
            }
            else
            {
                started = LaunchProcess(executable, appArguments, workingDirectory, environmentKeys, environmentValues);
            }
            if (started == null) throw new InvalidOperationException("The application process did not start.");
            process = started;
            processId = started.Id;
            metrics["pid"] = processId;
            metrics["earlyOverlayChecks"] = process.EarlyOverlays;
            metrics["mainOverlayChecks"] = process.MainOverlays;
            result["pid"] = processId;
            double spawnReturnedAt = Now(watch);
            metrics["processSpawnReturnedMs"] = Delta(spawnReturnedAt, baseline);
            metrics["processStartedMs"] = metrics["processSpawnReturnedMs"];
            AddEvent(events, "process-spawn", watch, baseline, Extra("pid", processId));
            WriteStatus(statusPath, "process-spawn", processId, watch, false);
            string actualProcessPath = started.Image();
            if (string.IsNullOrEmpty(actualProcessPath))
            {
                WriteStatus(statusPath, "process-unverified", processId, watch, false);
                throw new InvalidOperationException("Cannot verify the launched process path.");
            }
            string expectedProcessPath = Path.GetFullPath(executable);
            if (!string.Equals(Path.GetFullPath(actualProcessPath), expectedProcessPath, StringComparison.OrdinalIgnoreCase))
            {
                WriteStatus(statusPath, "process-unverified", processId, watch, false);
                throw new InvalidOperationException("The launched process is not the requested EXE (" + actualProcessPath + "); refusing to observe or close it.");
            }
            if (!started.Verified()) throw new InvalidOperationException("Cannot verify creation time and live process handle.");
            started.Arm(checked(timeoutMs + 10000));
            processVerified = true;
            metrics["processPathVerified"] = true;
            result["processPathVerified"] = true;
            double verifiedAt = Now(watch);
            metrics["processPathVerifiedMs"] = Delta(verifiedAt, baseline);
            AddEvent(events, "process", watch, baseline, Extra(
                "pid", processId,
                "pathVerified", true,
                "spawnReturnedMs", metrics["processSpawnReturnedMs"],
                "pathVerifiedMs", metrics["processPathVerifiedMs"]));
            WriteStatus(statusPath, "process", processId, watch, true);

            WindowChoice earlyChoice = null;
            WindowChoice preMainChoice = null;
            List<WindowChoice> preMainCandidates = new List<WindowChoice>();
            RECT preMainBounds = new RECT();
            RECT preMainSampleBounds = new RECT();
            byte[] preMainBaseline = null;
            bool preMainBaselineVisible = false;
            double preMainFoundAt = -1.0;
            double earlyFoundAt = -1.0;
            double earlyFirstFeedback = -1.0;
            double earlyFirstLower = -1.0;
            double earlyFirstUpper = -1.0;
            double earlyPainted = -1.0;
            double earlyPaintedLower = -1.0;
            double earlyPaintedUpper = -1.0;
            string earlyBaselineSource = "";
            bool earlyBaselineReady = true;
            bool earlyPreDiscovery = false;
            bool earlyClosed = false;
            bool earlyWasShown = false;
            bool earlyWaitLogged = false;
            int earlyOwnedPoints = 0;
            int earlySamples = 0;
            double earlyBackgroundFraction = 0.0;
            double earlyTextFraction = 0.0;
            double earlyAccentFraction = 0.0;
            string earlyThemeUsed = "";
            AccentBarStats earlyAccentBar = new AccentBarStats();
            double earlyCaptureTotal = 0.0;
            double earlyLastSampleStart = -1.0;
            double earlyQuietStart = -1.0;
            FrameStats earlyLastStats = new FrameStats();
            RECT earlyBounds = new RECT();
            RECT earlySampleBounds = new RECT();
            byte[] earlyBaselinePixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            byte[] earlyFramePixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            byte[] earlyPreviousPixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            FrameAnalyzer earlyAnalyzer = new FrameAnalyzer(CONTENT_WIDTH, CONTENT_HEIGHT);
            bool earlyOccluded = false;
            bool handoffSeen = false;
            double lastHintSampleEnd = -1.0;
            bool earlyDisappeared = false;
            byte[] initialHint = null;
            AccentBarStats initialBar = null;
            ThemePalette initialPalette = PaletteFor("paper");
            double lastMainSearchAt = -100000.0;
            double earlyDeadline = string.IsNullOrEmpty(earlyWindowClass) ? Now(watch) : Math.Min(Now(watch) + Math.Max(0, earlyWaitMs), baseline + timeoutMs);

            // earlyWaitMs bounds discovery only. Once an HWND has appeared,
            // keep observing up to the original run deadline, even on slow opens.
            while (Now(watch) < (earlyChoice == null ? earlyDeadline : baseline + timeoutMs))
            {
                bool exited;
                try { exited = process.HasExited; } catch { exited = true; }
                if (exited)
                {
                    AddEvent(events, "exited", watch, baseline, Extra("exitCode", SafeExitCode(process)));
                    status = "exited-early";
                    break;
                }
                if (preMainChoice == null && !string.IsNullOrEmpty(preferredWindowClass) && Now(watch) - lastMainSearchAt >= 10.0)
                {
                    lastMainSearchAt = Now(watch);
                    WindowChoice exact = FindWindowByClass(processId, preferredWindowClass);
                    if (exact != null)
                    {
                        preMainChoice = exact;
                        preMainCandidates.Add(exact);
                        preMainFoundAt = Now(watch);
                        preMainBounds = exact.Bounds;
                        preMainSampleBounds = CenterCrop(exact.Bounds, CONTENT_WIDTH, CONTENT_HEIGHT);
                        preMainBaselineVisible = IsWindowPresented(exact.Handle);
                        if (mainSampler == null) mainSampler = new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
                        preMainBaseline = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
                        if (!baselineFor(preMainSampleBounds, preMainBaseline) &&
                            (preMainBaselineVisible || !mainSampler.Capture(preMainSampleBounds, preMainBaseline) ||
                             IsWindowPresented(exact.Handle))) preMainBaseline = null;
                        metrics["windowFoundMs"] = Delta(preMainFoundAt, baseline);
                        AddEvent(events, "main-window-found", watch, baseline, Extra(
                            "class", exact.ClassName,
                            "title", exact.Title,
                            "bounds", new int[] { exact.Bounds.Left, exact.Bounds.Top, exact.Bounds.Right - exact.Bounds.Left, exact.Bounds.Bottom - exact.Bounds.Top },
                            "visible", preMainBaselineVisible,
                            "note", "exact main class match; baseline captured before foreground sampling"));
                    }
                }
                if (earlyChoice == null && !string.IsNullOrEmpty(earlyWindowClass))
                {
                    WindowChoice found = FindWindowByClass(processId, earlyWindowClass);
                    if (found != null)
                    {
                        earlyChoice = found;
                        earlyFoundAt = Now(watch);
                        earlyBounds = found.Bounds;
                        if (window == IntPtr.Zero) window = found.Handle;
                        earlySampleBounds = CenterCrop(earlyBounds, CONTENT_WIDTH, CONTENT_HEIGHT);
                        if (earlySampler == null) earlySampler = new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
                        earlyWasShown = found.Visible;
                        earlyLastSampleStart = baseline;
                        if (baselineFor(earlySampleBounds, earlyBaselinePixels))
                        {
                            earlyBaselineSource = "launch-center";
                            earlyPreDiscovery = found.Visible;
                        }
                        else if (!found.Visible && earlySampler.Capture(earlySampleBounds, earlyBaselinePixels) && !IsWindowPresented(found.Handle))
                        {
                            earlyBaselineSource = "window-rect-center";
                        }
                        earlyBaselineReady = !string.IsNullOrEmpty(earlyBaselineSource);
                        if (earlyBaselineReady)
                        {
                            Buffer.BlockCopy(earlyBaselinePixels, 0, earlyPreviousPixels, 0, earlyBaselinePixels.Length);
                            earlyQuietStart = -1.0;
                        }
                        AddEvent(events, "early-window-found", watch, baseline, Extra(
                            "class", found.ClassName,
                            "title", found.Title,
                            "bounds", new int[] { found.Bounds.Left, found.Bounds.Top, found.Bounds.Right - found.Bounds.Left, found.Bounds.Bottom - found.Bounds.Top },
                            "sampleBounds", new int[] { earlySampleBounds.Left, earlySampleBounds.Top, earlySampleBounds.Right - earlySampleBounds.Left, earlySampleBounds.Bottom - earlySampleBounds.Top },
                            "visible", found.Visible,
                            "baselineSource", earlyBaselineSource,
                            "preDiscovery", earlyPreDiscovery,
                            "note", "center ROI only; startup frame sampled without foreground and every counted frame requires WindowFromPoint root/PID ownership"));
                        if (!earlyBaselineReady)
                        {
                            AddEvent(events, "early-baseline-unavailable", watch, baseline, Extra("class", found.ClassName));
                            break;
                        }
                    }
                }
                // A staged main window can use the same HWND for both surfaces.
                if (preMainChoice != null && process.Owns(preMainChoice.Handle) && IsWindowPresented(preMainChoice.Handle)
                    && (earlyChoice == null || (earlyChoice.Handle != preMainChoice.Handle &&
                        (!process.Owns(earlyChoice.Handle) || !IsWindowPresented(earlyChoice.Handle) ||
                         IsAppForeground(preMainChoice.Handle, processId)))))
                {
                    handoffSeen = earlyWasShown && initialHint != null && !earlyOccluded && !earlyDisappeared && lastHintSampleEnd >= 0.0;
                    AddEvent(events, "handoff-window", watch, baseline, Extra("hintSampled", handoffSeen));
                    break;
                }
                if (earlyChoice != null)
                {
                    if (!process.Owns(earlyChoice.Handle))
                    {
                        earlyClosed = true;
                        AddEvent(events, "early-gone", watch, baseline, Extra("wasShown", earlyWasShown));
                        break;
                    }
                    if (!IsWindowPresented(earlyChoice.Handle))
                    {
                        if (earlyWasShown)
                        {
                            earlyClosed = true;
                            AddEvent(events, "early-hidden", watch, baseline, Extra("class", earlyChoice.ClassName));
                            break;
                        }
                        if (!earlyWaitLogged) AddEvent(events, "early-pending", watch, baseline, null);
                        earlyWaitLogged = true;
                        Thread.Sleep(1);
                        continue;
                    }
                    earlyWasShown = true;
                    RECT currentEarly = CenterCrop(WindowBounds(earlyChoice.Handle), CONTENT_WIDTH, CONTENT_HEIGHT);
                    if (!SameBounds(currentEarly, earlySampleBounds))
                    {
                        if (!baselineFor(currentEarly, earlyBaselinePixels))
                        {
                            AddEvent(events, "early-baseline-unavailable", watch, baseline, Extra("reason", "moved"));
                            break;
                        }
                        earlySampleBounds = currentEarly;
                        earlyBaselineSource = "launch-center";
                        earlyQuietStart = -1.0;
                        Buffer.BlockCopy(earlyBaselinePixels, 0, earlyPreviousPixels, 0, earlyBaselinePixels.Length);
                    }
                    earlyOwnedPoints = CountOwnedPoints(earlyChoice.Handle, processId, earlySampleBounds);
                    double captureStart, captureEnd;
                    string rejected = Sample(process, earlyChoice.Handle, earlySampleBounds, false, earlySampler, earlyFramePixels,
                        "early", watch, baseline, events, out captureStart, out captureEnd);
                    if (rejected != null)
                    {
                        if (!earlyOccluded) AddEvent(events, "early-occluded", watch, baseline, Extra("reason", rejected));
                        earlyOccluded = true;
                        earlyQuietStart = -1.0;
                        Thread.Sleep(1);
                        continue;
                    }
                    earlySamples++;
                    earlyCaptureTotal += captureEnd - captureStart;
                    FrameStats earlyStats;
                    earlyAnalyzer.Analyze(earlyFramePixels, earlyBaselinePixels, earlyPreviousPixels, out earlyStats);
                    earlyLastStats = earlyStats;
                    bool changedPrevious = earlyStats.ChangedPrevious > Math.Max(12, (int)(CONTENT_WIDTH * CONTENT_HEIGHT * 0.0005)) || earlyStats.MeanPrevious > 0.5;
                    if (changedPrevious) earlyQuietStart = -1.0;
                    else if (earlyQuietStart < 0.0) earlyQuietStart = captureEnd;
                    double backgroundFraction;
                    double textFraction;
                    double accentFraction;
                    string themeUsed;
                    bool looksLikeInkstone = ContentLooksLikeInkstone(
                        earlyFramePixels, CONTENT_WIDTH, CONTENT_HEIGHT, expectedTheme, earlyStats.EdgeFraction, true,
                        out backgroundFraction, out textFraction, out accentFraction, out themeUsed);
                    earlyBackgroundFraction = backgroundFraction;
                    earlyTextFraction = textFraction;
                    earlyAccentFraction = accentFraction;
                    earlyThemeUsed = themeUsed;
                    if (looksLikeInkstone)
                    {
                        earlyAccentBar = FindAccentBar(earlyFramePixels, CONTENT_WIDTH, CONTENT_HEIGHT, PaletteFor(string.IsNullOrEmpty(themeUsed) ? "paper" : themeUsed));
                    }
                    else
                    {
                        earlyAccentBar = new AccentBarStats();
                    }
                    bool earlyContent = earlyStats.ChangedBaseline >= FRAME_CHANGED_MIN
                        && earlyStats.MeanBaseline >= FRAME_MEAN_MIN
                        && looksLikeInkstone
                        && earlyAccentBar.Valid;
                    if (initialHint != null && !earlyDisappeared && (!looksLikeInkstone ||
                        !RetainsHint(initialHint, earlyFramePixels, CONTENT_WIDTH, CONTENT_HEIGHT, initialBar, initialPalette)))
                    {
                        earlyDisappeared = true;
                        AddEvent(events, "early-content-lost", watch, baseline, null);
                    }
                    if (earlyFirstFeedback < 0.0 && earlyContent)
                    {
                        initialHint = (byte[])earlyFramePixels.Clone();
                        initialBar = earlyAccentBar;
                        initialPalette = PaletteFor(themeUsed);
                        earlyFirstLower = earlyLastSampleStart;
                        earlyFirstUpper = captureEnd;
                        earlyFirstFeedback = captureEnd;
                        AddEvent(events, "early-first-feedback", watch, baseline, Extra(
                            "changed", earlyStats.ChangedBaseline,
                            "mean", Math.Round(earlyStats.MeanBaseline, 3),
                            "lumaStd", Math.Round(earlyStats.LumaStd, 3),
                            "edge", Math.Round(earlyStats.EdgeFraction, 4),
                            "background", Math.Round(backgroundFraction, 4),
                            "text", Math.Round(textFraction, 4),
                            "accent", Math.Round(accentFraction, 5),
                            "accentBar", earlyAccentBar.Count,
                            "accentBarWidth", earlyAccentBar.Width,
                            "accentBarHeight", earlyAccentBar.Height,
                            "accentAboveText", earlyAccentBar.AboveText,
                            "accentBelowText", earlyAccentBar.BelowText,
                            "accentBarValid", earlyAccentBar.Valid,
                            "theme", themeUsed,
                            "ownedPoints", earlyOwnedPoints,
                            "baselineSource", earlyBaselineSource,
                            "preDiscovery", earlyPreDiscovery,
                            "lower", Delta(earlyFirstLower, baseline),
                            "upper", Delta(earlyFirstUpper, baseline)));
                        if (capture) SaveSample(evidence, evidenceDirectory, "early-first-feedback.bmp", CONTENT_WIDTH, CONTENT_HEIGHT, earlyFramePixels, Delta(captureEnd, baseline));
                    }
                    if (earlyFirstFeedback >= 0.0 && earlyPainted < 0.0 && earlyQuietStart >= 0.0 && captureEnd - earlyQuietStart >= MAIN_QUIET_MS && earlyContent && earlyStats.LumaStd >= MAIN_LUMA_STD_MIN && earlyStats.EdgeFraction >= MAIN_EDGE_MIN)
                    {
                        earlyPaintedLower = earlyQuietStart;
                        earlyPaintedUpper = captureEnd;
                        earlyPainted = earlyQuietStart;
                        AddEvent(events, "early-painted", watch, baseline, Extra(
                            "changed", earlyStats.ChangedBaseline,
                            "lumaStd", Math.Round(earlyStats.LumaStd, 3),
                            "edge", Math.Round(earlyStats.EdgeFraction, 4),
                            "background", Math.Round(backgroundFraction, 4),
                            "text", Math.Round(textFraction, 4),
                            "accent", Math.Round(accentFraction, 5),
                            "accentBar", earlyAccentBar.Count,
                            "accentBarWidth", earlyAccentBar.Width,
                            "accentBarHeight", earlyAccentBar.Height,
                            "accentAboveText", earlyAccentBar.AboveText,
                            "accentBelowText", earlyAccentBar.BelowText,
                            "accentBarValid", earlyAccentBar.Valid,
                            "theme", themeUsed,
                            "quietMs", Math.Round(captureEnd - earlyQuietStart, 3),
                            "lower", Delta(earlyPaintedLower, baseline),
                            "upper", Delta(earlyPaintedUpper, baseline)));
                        if (capture) SaveSample(evidence, evidenceDirectory, "early-painted.bmp", CONTENT_WIDTH, CONTENT_HEIGHT, earlyFramePixels, Delta(captureEnd, baseline));
                    }
                    Buffer.BlockCopy(earlyFramePixels, 0, earlyPreviousPixels, 0, earlyFramePixels.Length);
                    earlyLastSampleStart = captureStart;
                    lastHintSampleEnd = captureEnd;
                    // Continue until the main surface appears or the hint leaves.
                    // A stable hint alone does not prove a continuous handoff.
                }
                Thread.Sleep(1);
            }
            if (earlySampler != null)
            {
                earlySampler.Dispose();
                earlySampler = null;
            }
            if (status == "exited-early") throw new InvalidOperationException("The application exited before a window appeared.");
            metrics["earlyWindowClass"] = earlyWindowClass;
            metrics["earlyFoundMs"] = Maybe(Delta(earlyFoundAt, baseline), earlyFoundAt >= 0.0);
            metrics["earlyFirstFeedbackMs"] = Maybe(Delta(earlyFirstFeedback, baseline), earlyFirstFeedback >= 0.0);
            metrics["earlyFirstFeedbackLowerMs"] = Maybe(Delta(earlyFirstLower, baseline), earlyFirstLower >= 0.0);
            metrics["earlyFirstFeedbackUpperMs"] = Maybe(Delta(earlyFirstUpper, baseline), earlyFirstUpper >= 0.0);
            metrics["earlyFirstFeedbackValid"] = earlyFirstFeedback >= 0.0;
            metrics["earlyPaintedMs"] = Maybe(Delta(earlyPainted, baseline), earlyPainted >= 0.0);
            metrics["earlyPaintedLowerMs"] = Maybe(Delta(earlyPaintedLower, baseline), earlyPaintedLower >= 0.0);
            metrics["earlyPaintedUpperMs"] = Maybe(Delta(earlyPaintedUpper, baseline), earlyPaintedUpper >= 0.0);
            metrics["earlyBaselineSource"] = earlyBaselineSource;
            metrics["earlyBaselineReady"] = earlyBaselineReady;
            metrics["earlyPreDiscovery"] = earlyPreDiscovery;
            metrics["earlyClosed"] = earlyClosed;
            metrics["earlyOccluded"] = earlyOccluded;
            // An uncloaked HWND alone does not prove the visual handoff.
            metrics["handoffObserved"] = false;
            metrics["lastHintSampleEndMs"] = Maybe(Delta(lastHintSampleEnd, baseline), lastHintSampleEnd >= 0.0);
            metrics["earlyDisappeared"] = earlyDisappeared;
            metrics["earlyOwnedPoints"] = earlyOwnedPoints;
            metrics["earlySampleWidth"] = CONTENT_WIDTH;
            metrics["earlySampleHeight"] = CONTENT_HEIGHT;
            metrics["earlySamples"] = earlySamples;
            metrics["earlyCaptureAvgMs"] = earlySamples > 0 ? Math.Round(earlyCaptureTotal / earlySamples, 3) : 0.0;
            metrics["earlyBackgroundFraction"] = Math.Round(earlyBackgroundFraction, 4);
            metrics["earlyTextFraction"] = Math.Round(earlyTextFraction, 4);
            metrics["earlyAccentFraction"] = Math.Round(earlyAccentFraction, 5);
            metrics["earlyThemeUsed"] = earlyThemeUsed;
            metrics["earlyAccentBarCount"] = earlyAccentBar.Count;
            metrics["earlyAccentBarWidth"] = earlyAccentBar.Width;
            metrics["earlyAccentBarHeight"] = earlyAccentBar.Height;
            metrics["earlyAccentAboveText"] = earlyAccentBar.AboveText;
            metrics["earlyAccentBelowText"] = earlyAccentBar.BelowText;
            metrics["earlyAccentBarValid"] = earlyAccentBar.Valid;
            metrics["earlyCandidateSaved"] = false;
            metrics["earlyLastChangedPixels"] = earlyLastStats.ChangedBaseline;
            metrics["earlyLastMean"] = Math.Round(earlyLastStats.MeanBaseline, 3);
            if (earlyChoice != null && earlyFirstFeedback < 0.0)
            {
                AddEvent(events, "no-early-visible-feedback", watch, baseline, Extra("class", earlyChoice.ClassName, "ownedPoints", earlyOwnedPoints, "baselineSource", earlyBaselineSource));
            }
            if (earlyChoice != null)
            {
                result["earlyWindow"] = Extra(
                    "class", earlyChoice.ClassName,
                    "title", earlyChoice.Title,
                    "bounds", new int[] { earlyChoice.Bounds.Left, earlyChoice.Bounds.Top, earlyChoice.Bounds.Right - earlyChoice.Bounds.Left, earlyChoice.Bounds.Bottom - earlyChoice.Bounds.Top },
                    "sampleBounds", new int[] { earlySampleBounds.Left, earlySampleBounds.Top, earlySampleBounds.Right - earlySampleBounds.Left, earlySampleBounds.Bottom - earlySampleBounds.Top },
                    "visible", earlyChoice.Visible,
                    "baselineSource", earlyBaselineSource,
                    "preDiscovery", earlyPreDiscovery);
            }

            double windowDeadline = Math.Min(Now(watch) + visibleTimeoutMs, baseline + timeoutMs);
            WindowChoice choice = preMainChoice;
            List<WindowChoice> windowCandidates = preMainCandidates;
            while (choice == null && Now(watch) < windowDeadline)
            {
                bool exited;
                try { exited = process.HasExited; } catch { exited = true; }
                if (exited)
                {
                    AddEvent(events, "exited", watch, baseline, Extra("exitCode", SafeExitCode(process)));
                    status = "exited-early";
                    break;
                }
                choice = FindAppWindow(processId, preferredWindowClass, earlyWindowClass, out windowCandidates);
                if (choice != null) break;
                Thread.Sleep(1);
            }
            if (status == "exited-early") throw new InvalidOperationException("The application exited before a window appeared.");
            if (choice == null) throw new TimeoutException("No application window appeared within " + visibleTimeoutMs.ToString(CultureInfo.InvariantCulture) + " ms.");

            window = choice.Handle;
            windowCandidates.Sort(delegate(WindowChoice left, WindowChoice right) { return right.Area.CompareTo(left.Area); });
            List<object> candidateList = new List<object>();
            int candidateLimit = Math.Min(12, windowCandidates.Count);
            for (int index = 0; index < candidateLimit; index++)
            {
                WindowChoice candidate = windowCandidates[index];
                candidateList.Add(Extra(
                    "class", candidate.ClassName,
                    "title", candidate.Title,
                    "bounds", new int[] { candidate.Bounds.Left, candidate.Bounds.Top, candidate.Bounds.Right - candidate.Bounds.Left, candidate.Bounds.Bottom - candidate.Bounds.Top },
                    "visible", candidate.Visible,
                    "selection", candidate.Selection));
            }
            result["windowCandidates"] = candidateList;
            result["window"] = Extra(
                "class", choice.ClassName,
                "title", choice.Title,
                "selection", choice.Selection,
                "bounds", new int[] { choice.Bounds.Left, choice.Bounds.Top, choice.Bounds.Right - choice.Bounds.Left, choice.Bounds.Bottom - choice.Bounds.Top },
                "visible", choice.Visible,
                "dpi", GetDpiForWindow(choice.Handle));
            if (!metrics.ContainsKey("windowFoundMs") || metrics["windowFoundMs"] == null)
            {
                metrics["windowFoundMs"] = Delta(Now(watch), baseline);
            }
            metrics["windowClass"] = choice.ClassName;
            metrics["windowSelection"] = choice.Selection;
            metrics["windowTitle"] = choice.Title;
            metrics["boundsLeft"] = choice.Bounds.Left;
            metrics["boundsTop"] = choice.Bounds.Top;
            metrics["boundsWidth"] = choice.Bounds.Right - choice.Bounds.Left;
            metrics["boundsHeight"] = choice.Bounds.Bottom - choice.Bounds.Top;
            AddEvent(events, "window", watch, baseline, Extra(
                "class", choice.ClassName,
                "title", choice.Title,
                "selection", choice.Selection,
                "bounds", new int[] { choice.Bounds.Left, choice.Bounds.Top, choice.Bounds.Right - choice.Bounds.Left, choice.Bounds.Bottom - choice.Bounds.Top },
                "visible", choice.Visible));
            WriteStatus(statusPath, "window", processId, watch, true);

            RECT mainWindowBounds = preMainBaseline != null ? preMainBounds : choice.Bounds;
            RECT bounds = preMainBaseline != null ? preMainSampleBounds : CenterCrop(mainWindowBounds, CONTENT_WIDTH, CONTENT_HEIGHT);
            byte[] baselinePixels = preMainBaseline != null ? preMainBaseline : new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            byte[] framePixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            byte[] previousPixels = new byte[CONTENT_WIDTH * CONTENT_HEIGHT * 4];
            mainSampler = mainSampler != null ? mainSampler : new ScreenSampler(CONTENT_WIDTH, CONTENT_HEIGHT);
            ScreenSampler sampler = mainSampler;
            try
            {
                if (preMainBaseline == null && !baselineFor(bounds, baselinePixels) &&
                    (IsWindowPresented(window) || !sampler.Capture(bounds, baselinePixels) || IsWindowPresented(window)))
                    throw new InvalidOperationException("No matching pre-display reference for the main center ROI.");
                Buffer.BlockCopy(baselinePixels, 0, previousPixels, 0, baselinePixels.Length);
                bool baselineVisible = preMainBaseline != null ? preMainBaselineVisible : choice.Visible;
                metrics["baselineCapturedWhileVisible"] = baselineVisible;
                AddEvent(events, "baseline", watch, baseline, Extra("visible", baselineVisible, "sampleBounds", new int[] { bounds.Left, bounds.Top, bounds.Right - bounds.Left, bounds.Bottom - bounds.Top }));

                FrameAnalyzer analyzer = new FrameAnalyzer(CONTENT_WIDTH, CONTENT_HEIGHT);
                FrameStats stats;
                double firstFeedback = -1.0;
                double firstLower = -1.0;
                double firstUpper = -1.0;
                double mainPicture = -1.0;
                double mainLower = -1.0;
                double mainUpper = -1.0;
                double lastSampleStart = baseline;
                bool mainDisappeared = false;
                bool interrupted = false;
                bool firstMainSample = true;
                bool settleObserved = false;
                double quietStart = -1.0;
                double foregroundAt = -1.0;
                double nativeVisibleAt = -1.0;
                bool foregroundSeen = false;
                bool foregroundLost = false;
                bool foregroundAssisted = false;
                int foregroundAssistAttempts = 0;
                bool occluded = false;
                bool nativeVisibleRecorded = false;
                bool rectChanged = false;
                int samples = 0;
                double captureTotal = 0.0;
                double sampleStart = Now(watch);
                double lastContent = -1.0;
                int lastOwnedPoints = 0;
                double mainBackgroundFraction = 0.0;
                double mainTextFraction = 0.0;
                double mainAccentFraction = 0.0;
                string mainThemeUsed = "";
                FrameStats lastStats = new FrameStats();
                double samplingDeadline = Math.Min(Now(watch) + visibleTimeoutMs, baseline + timeoutMs);

                while (Now(watch) < samplingDeadline)
                {
                    bool exited;
                    try { exited = process.HasExited; } catch { exited = true; }
                    if (exited)
                    {
                        AddEvent(events, "exited", watch, baseline, Extra("exitCode", SafeExitCode(process)));
                        break;
                    }
                    if (!process.Owns(window)) { interrupted = true; break; }
                    if (!IsWindowPresented(window))
                    {
                        if (nativeVisibleRecorded || handoffSeen)
                        {
                            mainDisappeared = true;
                            AddEvent(events, "main-hidden-after-show", watch, baseline, null);
                            break;
                        }
                        Thread.Sleep(1);
                        continue;
                    }
                    if (!nativeVisibleRecorded)
                    {
                        nativeVisibleRecorded = true;
                        nativeVisibleAt = Now(watch);
                        AddEvent(events, "native-visible", watch, baseline, Extra("note", "cross-check only; not visible feedback"));
                    }
                    bool foreground = IsAppForeground(window, processId);
                    if (!foreground)
                    {
                        if (foregroundSeen)
                        {
                            foregroundLost = true;
                            AddEvent(events, "foreground-lost", watch, baseline, null);
                            break;
                        }
                        if (handoffSeen && !interrupted)
                        {
                            interrupted = true;
                            AddEvent(events, "handoff-unverified", watch, baseline, Extra("reason", "foreground"));
                        }
                        Thread.Sleep(1);
                        continue;
                    }
                    if (!foregroundSeen)
                    {
                        foregroundSeen = true;
                        foregroundAt = Now(watch);
                        AddEvent(events, "foreground", watch, baseline, Extra("pid", processId, "assisted", foregroundAssisted));
                        WriteStatus(statusPath, "visible", processId, watch, true);
                    }
                    RECT currentBounds = CenterCrop(WindowBounds(window), CONTENT_WIDTH, CONTENT_HEIGHT);
                    if (!SameBounds(currentBounds, bounds))
                    {
                        rectChanged = true;
                        if (!baselineFor(currentBounds, baselinePixels))
                        {
                            interrupted = true;
                            AddEvent(events, "main-baseline-unavailable", watch, baseline, Extra("reason", "moved"));
                            break;
                        }
                        bounds = currentBounds;
                        quietStart = -1.0;
                        Buffer.BlockCopy(baselinePixels, 0, previousPixels, 0, baselinePixels.Length);
                        AddEvent(events, "bounds-refresh", watch, baseline, Extra("bounds", new int[] { bounds.Left, bounds.Top, bounds.Right - bounds.Left, bounds.Bottom - bounds.Top }));
                    }
                    lastOwnedPoints = CountOwnedPoints(window, processId, bounds);
                    double captureStart, captureEnd;
                    string blocked = Sample(process, window, bounds, true, sampler, framePixels, "main", watch, baseline,
                        events, out captureStart, out captureEnd);
                    if (firstMainSample)
                    {
                        firstMainSample = false;
                        metrics["handoffGapMs"] = Maybe(Delta(captureStart, lastHintSampleEnd), lastHintSampleEnd >= 0.0);
                    }
                    if (blocked != null)
                    {
                        if (!occluded) AddEvent(events, "occluded", watch, baseline, Extra("ownedPoints", lastOwnedPoints, "reason", blocked));
                        occluded = true;
                        interrupted = true;
                        quietStart = -1.0;
                        Thread.Sleep(1);
                        continue;
                    }
                    captureTotal += captureEnd - captureStart;
                    samples++;
                    analyzer.Analyze(framePixels, baselinePixels, previousPixels, out stats);
                    lastStats = stats;
                    double frameEnd = captureEnd;
                    bool changedPrevious = stats.ChangedPrevious > Math.Max(12, (int)(CONTENT_WIDTH * CONTENT_HEIGHT * 0.0005)) || stats.MeanPrevious > 0.5;
                    if (changedPrevious)
                    {
                        quietStart = -1.0;
                    }
                    else if (quietStart < 0.0)
                    {
                        quietStart = frameEnd;
                    }
                    bool mainLooksLikeInkstone = ContentLooksLikeInkstone(
                        framePixels, CONTENT_WIDTH, CONTENT_HEIGHT, expectedTheme, stats.EdgeFraction, false,
                        out mainBackgroundFraction, out mainTextFraction, out mainAccentFraction, out mainThemeUsed);
                    bool content = stats.ChangedBaseline >= FRAME_CHANGED_MIN && stats.MeanBaseline >= FRAME_MEAN_MIN && mainLooksLikeInkstone;
                    if (handoffSeen && samples == 1 && !interrupted)
                    {
                        if (content) metrics["handoffObserved"] = true;
                        else
                        {
                            interrupted = true;
                            AddEvent(events, "handoff-unverified", watch, baseline, Extra("reason", "first-main-pixels"));
                        }
                    }
                    if (content) lastContent = frameEnd;
                    else if (firstFeedback >= 0.0 && !mainDisappeared)
                    {
                        mainDisappeared = true;
                        AddEvent(events, "main-content-lost", watch, baseline, Extra("lastContent", Delta(lastContent, baseline)));
                    }
                    if (firstFeedback < 0.0 && content)
                    {
                        firstLower = lastSampleStart;
                        firstUpper = frameEnd;
                        firstFeedback = frameEnd;
                        AddEvent(events, "first-feedback", watch, baseline, Extra(
                            "changed", stats.ChangedBaseline,
                            "mean", Math.Round(stats.MeanBaseline, 3),
                            "lumaStd", Math.Round(stats.LumaStd, 3),
                            "edge", Math.Round(stats.EdgeFraction, 4),
                            "background", Math.Round(mainBackgroundFraction, 4),
                            "text", Math.Round(mainTextFraction, 4),
                            "theme", mainThemeUsed,
                            "ownedPoints", lastOwnedPoints,
                            "lower", Delta(firstLower, baseline),
                            "upper", Delta(firstUpper, baseline)));
                        if (capture) SaveSample(evidence, evidenceDirectory, "first-feedback.bmp", CONTENT_WIDTH, CONTENT_HEIGHT, framePixels, Delta(frameEnd, baseline));
                    }
                    if (firstFeedback >= 0.0 && mainPicture < 0.0 && quietStart >= 0.0 && frameEnd - quietStart >= MAIN_QUIET_MS && frameEnd - firstFeedback >= 80.0 && content && stats.LumaStd >= MAIN_LUMA_STD_MIN && stats.EdgeFraction >= MAIN_EDGE_MIN)
                    {
                        mainLower = quietStart;
                        mainUpper = frameEnd;
                        mainPicture = quietStart;
                        AddEvent(events, "main-picture", watch, baseline, Extra(
                            "changed", stats.ChangedBaseline,
                            "mean", Math.Round(stats.MeanBaseline, 3),
                            "lumaStd", Math.Round(stats.LumaStd, 3),
                            "edge", Math.Round(stats.EdgeFraction, 4),
                            "background", Math.Round(mainBackgroundFraction, 4),
                            "text", Math.Round(mainTextFraction, 4),
                            "theme", mainThemeUsed,
                            "quietMs", Math.Round(frameEnd - quietStart, 3),
                            "lower", Delta(mainLower, baseline),
                            "upper", Delta(mainUpper, baseline)));
                        if (capture) SaveSample(evidence, evidenceDirectory, "main-picture.bmp", CONTENT_WIDTH, CONTENT_HEIGHT, framePixels, Delta(frameEnd, baseline));
                    }
                    Buffer.BlockCopy(framePixels, 0, previousPixels, 0, framePixels.Length);
                    lastSampleStart = captureStart;
                    if (mainPicture >= 0.0 && frameEnd - mainUpper >= Math.Max(0, settleMs))
                    {
                        settleObserved = true;
                        break;
                    }
                    Thread.Sleep(1);
                }

                metrics["windowVisibleMs"] = Maybe(Delta(nativeVisibleAt, baseline), nativeVisibleAt >= 0.0);
                metrics["foregroundMs"] = Maybe(Delta(foregroundAt, baseline), foregroundAt >= 0.0);
                metrics["firstFeedbackMs"] = Maybe(Delta(firstFeedback, baseline), firstFeedback >= 0.0);
                metrics["firstFeedbackLowerMs"] = Maybe(Delta(firstLower, baseline), firstLower >= 0.0);
                metrics["firstFeedbackUpperMs"] = Maybe(Delta(firstUpper, baseline), firstUpper >= 0.0);
                metrics["firstFeedbackValid"] = firstFeedback >= 0.0 && !foregroundLost;
                metrics["mainPictureMs"] = Maybe(Delta(mainPicture, baseline), mainPicture >= 0.0);
                metrics["mainPictureLowerMs"] = Maybe(Delta(mainLower, baseline), mainLower >= 0.0);
                metrics["mainPictureUpperMs"] = Maybe(Delta(mainUpper, baseline), mainUpper >= 0.0);
                metrics["mainDisappeared"] = mainDisappeared;
                metrics["interrupted"] = interrupted;
                metrics["mainOccluded"] = occluded;
                metrics["mainPictureValid"] = mainPicture >= 0.0 && settleObserved && !mainDisappeared && !interrupted && !foregroundLost;
                metrics["lastContentMs"] = Maybe(Delta(lastContent, baseline), lastContent >= 0.0);
                metrics["lastChangedPixels"] = lastStats.ChangedBaseline;
                metrics["lastMean"] = Math.Round(lastStats.MeanBaseline, 3);
                metrics["lastLumaStd"] = Math.Round(lastStats.LumaStd, 3);
                metrics["lastEdge"] = Math.Round(lastStats.EdgeFraction, 4);
                metrics["lastOwnedPoints"] = lastOwnedPoints;
                metrics["mainBackgroundFraction"] = Math.Round(mainBackgroundFraction, 4);
                metrics["mainTextFraction"] = Math.Round(mainTextFraction, 4);
                metrics["mainAccentFraction"] = Math.Round(mainAccentFraction, 5);
                metrics["mainThemeUsed"] = mainThemeUsed;
                metrics["mainSampleWidth"] = CONTENT_WIDTH;
                metrics["mainSampleHeight"] = CONTENT_HEIGHT;
                metrics["foregroundLost"] = foregroundLost;
                metrics["foregroundAssisted"] = foregroundAssisted;
                metrics["foregroundAssistAttempts"] = foregroundAssistAttempts;
                metrics["occluded"] = occluded;
                metrics["rectChanged"] = rectChanged;
                metrics["samples"] = samples;
                metrics["sampleSpanMs"] = samples > 0 ? Math.Round(Now(watch) - sampleStart, 3) : 0.0;
                metrics["captureAvgMs"] = samples > 0 ? Math.Round(captureTotal / samples, 3) : 0.0;
                metrics["sampleIntervalAvgMs"] = samples > 1 ? Math.Round((Now(watch) - sampleStart) / samples, 3) : 0.0;

                if (firstFeedback < 0.0)
                {
                    if (earlyFirstFeedback >= 0.0)
                    {
                        status = "early-only";
                        AddEvent(events, "main-no-visible-feedback", watch, baseline, Extra("changed", lastStats.ChangedBaseline, "mean", Math.Round(lastStats.MeanBaseline, 3), "note", "startup-frame evidence exists; main window did not provide foreground pixel feedback"));
                    }
                    else
                    {
                        status = "no-visible-feedback";
                        AddEvent(events, "no-visible-feedback", watch, baseline, Extra("changed", lastStats.ChangedBaseline, "mean", Math.Round(lastStats.MeanBaseline, 3), "note", "foreground PID and window rectangle were required for the main window; no startup-frame evidence was available"));
                    }
                }
                else if (mainPicture < 0.0)
                {
                    status = "no-main-picture";
                    AddEvent(events, "no-main-picture", watch, baseline, Extra("lastContentMs", metrics["lastContentMs"], "lumaStd", Math.Round(lastStats.LumaStd, 3), "edge", Math.Round(lastStats.EdgeFraction, 4)));
                }
                else
                {
                    status = "ok";
                }

                if (mainDisappeared) status = "main-content-lost";
                else if (interrupted || foregroundLost) status = "interrupted";
                else if (status == "ok" && !settleObserved) status = "settled-unverified";
                if (status == "ok")
                {
                    double settledStart, settledAt;
                    string reason = Sample(process, window, bounds, true, sampler, framePixels, "main", watch, baseline,
                        events, out settledStart, out settledAt);
                    if (reason == null)
                    {
                        analyzer.Analyze(framePixels, baselinePixels, previousPixels, out stats);
                        if (stats.ChangedBaseline < FRAME_CHANGED_MIN || stats.MeanBaseline < FRAME_MEAN_MIN ||
                            stats.LumaStd < MAIN_LUMA_STD_MIN || stats.EdgeFraction < MAIN_EDGE_MIN ||
                            !ContentLooksLikeInkstone(framePixels, CONTENT_WIDTH, CONTENT_HEIGHT, expectedTheme, stats.EdgeFraction,
                                false, out mainBackgroundFraction, out mainTextFraction, out mainAccentFraction, out mainThemeUsed)) reason = "content-lost";
                    }
                    metrics["settledMs"] = Delta(settledAt, baseline);
                    AddEvent(events, "settled", watch, baseline, Extra("blocked", reason));
                    if (reason != null)
                    {
                        status = "settled-unverified";
                        metrics["mainPictureValid"] = false;
                    }
                    else if (capture) SaveSample(evidence, evidenceDirectory, "settled.bmp", CONTENT_WIDTH, CONTENT_HEIGHT, framePixels, Delta(settledAt, baseline));
                }

                AutomationElement editor = null;
                RECT editorBounds;
                string editorName = "";
                string editorType = "";
                // A stable, readable preview can still be read-only. Observe the
                // transition within the original deadline without requesting focus.
                bool seenFixture = false;
                while (status == "ok" && Now(watch) < samplingDeadline)
                {
                    double intervalStart, intervalEnd;
                    string reason = Sample(process, window, bounds, true, sampler, framePixels, "main", watch, baseline,
                        events, out intervalStart, out intervalEnd);
                    if (reason == null)
                    {
                        analyzer.Analyze(framePixels, baselinePixels, previousPixels, out stats);
                        if (stats.ChangedBaseline < FRAME_CHANGED_MIN || stats.MeanBaseline < FRAME_MEAN_MIN ||
                            stats.LumaStd < MAIN_LUMA_STD_MIN || stats.EdgeFraction < MAIN_EDGE_MIN ||
                            !ContentLooksLikeInkstone(framePixels, CONTENT_WIDTH, CONTENT_HEIGHT, expectedTheme, stats.EdgeFraction,
                                false, out mainBackgroundFraction, out mainTextFraction, out mainAccentFraction, out mainThemeUsed)) reason = "content-lost";
                    }
                    if (reason != null)
                    {
                        AddEvent(events, "interrupted", watch, baseline, Extra("reason", reason));
                        metrics["mainPictureValid"] = false;
                        status = "interrupted";
                        break;
                    }
                    editor = null;
                    try
                    {
                        editor = FindEditor(window);
                        if (editor != null)
                        {
                            editorName = editor.Current.Name;
                            editorType = editor.Current.ControlType.ProgrammaticName;
                            if (ElementRectangle(editor, out editorBounds))
                            {
                                metrics["editorLeft"] = editorBounds.Left;
                                metrics["editorTop"] = editorBounds.Top;
                                metrics["editorWidth"] = editorBounds.Right - editorBounds.Left;
                                metrics["editorHeight"] = editorBounds.Bottom - editorBounds.Top;
                            }
                            if (!metrics.ContainsKey("uiaEditorMs"))
                            {
                                metrics["uiaEditorMs"] = Delta(Now(watch), baseline);
                                AddEvent(events, "uia-editor", watch, baseline, Extra("name", editorName, "type", editorType, "found", true));
                            }
                            bool writable = false;
                            bool fixture = appArguments.Length == 1 && ElementRectangle(editor, out editorBounds) &&
                                editorBounds.Left < bounds.Right && editorBounds.Right > bounds.Left &&
                                editorBounds.Top < bounds.Bottom && editorBounds.Bottom > bounds.Top &&
                                WindowTitle(window).IndexOf(Path.GetFileName(appArguments[0]), StringComparison.OrdinalIgnoreCase) >= 0 &&
                                MatchesFixture(editor, appArguments[0], out writable) && Blocked(process, window, bounds, true) == null;
                            string focusName, focusType;
                            bool natural = fixture && writable && EditorFocused(window, processId, editor, out focusName, out focusType)
                                && Blocked(process, window, bounds, true) == null;
                            // These are observation upper bounds. UIA cannot timestamp the first glyph.
                            if (seenFixture && !fixture) { status = "target-lost"; break; }
                            if (fixture && !seenFixture)
                            {
                                seenFixture = true;
                                metrics["targetBodyValid"] = true;
                                metrics["targetBodyObservedMs"] = Delta(Now(watch), baseline);
                                AddEvent(events, "editor-fixture", watch, baseline, Extra("matches", true, "naturalWritable", natural));
                            }
                            if (natural && Now(watch) < samplingDeadline)
                            {
                                metrics["naturalWritableValid"] = true;
                                metrics["naturalWritableObservedMs"] = Delta(Now(watch), baseline);
                                AddEvent(events, "natural-writable", watch, baseline, null);
                                break;
                            }
                        }
                        else if (seenFixture) { status = "target-lost"; break; }
                    }
                    catch (Exception uiaError)
                    {
                        AddEvent(events, "uia-editor", watch, baseline, Extra("found", false, "error", uiaError.Message));
                        if (seenFixture) { status = "target-lost"; break; }
                    }
                }
                try
                {
                    AutomationElement statusElement = editor != null && process.Owns(window)
                        ? FindByName(window, "\u6240\u6709\u66f4\u6539\u5df2\u4fdd\u5b58") : null;
                    if (statusElement != null)
                    {
                        metrics["uiaStatusMs"] = Delta(Now(watch), baseline);
                        AddEvent(events, "uia-status", watch, baseline, Extra("found", true));
                    }
                    else
                    {
                        AddEvent(events, "uia-status", watch, baseline, Extra("found", false));
                    }
                }
                catch (Exception statusError)
                {
                    AddEvent(events, "uia-status", watch, baseline, Extra("found", false, "error", statusError.Message));
                }
                metrics["uiaCrossCheckMs"] = Delta(Now(watch), baseline);

                if (status == "ok" && (!metrics.ContainsKey("targetBodyValid") || !true.Equals(metrics["targetBodyValid"]))) status = "target-unverified";
                if (status == "ok" && (!metrics.ContainsKey("naturalWritableValid") || !true.Equals(metrics["naturalWritableValid"]))) status = "writable-unverified";
                if (typing && status == "ok")
                {
                    string focusedName = "";
                    string focusedType = "";
                    Func<bool> targetReady = delegate {
                        if (!exclusiveDesktop || foregroundLost || !process.Owns(window) || !IsWindowPresented(window)) return false;
                        StringBuilder title = new StringBuilder(1024);
                        GetWindowText(window, title, title.Capacity);
                        if (appArguments.Length != 1 || title.ToString().IndexOf(Path.GetFileName(appArguments[0]), StringComparison.OrdinalIgnoreCase) < 0) return false;
                        return EditorFocused(window, processId, editor, out focusedName, out focusedType)
                            && process.Owns(window) && GetForegroundWindow() == window && !ModifierHeld();
                    };
                    bool canType = targetReady();
                    if (!canType)
                    {
                        metrics["typingSkipped"] = editor == null ? "editor-not-found" : "editor-not-focused";
                        metrics["typingValid"] = false;
                        AddEvent(events, "typing-skipped", watch, baseline, Extra(
                            "reason", editor == null ? "editor-not-found" : "editor-not-focused",
                            "focusedName", focusedName,
                            "focusedType", focusedType,
                            "note", "no global keystrokes were sent; QA should cover this state"));
                    }
                    else if (ElementRectangle(editor, out editorBounds))
                    {
                        int typingWidth = Math.Min(editorBounds.Right - editorBounds.Left, 2048);
                        int typingHeight = Math.Min(editorBounds.Bottom - editorBounds.Top, 480);
                        // The startup fixture opens at its first line. UI Automation can
                        // report the full scrollable area, whose center misses the caret.
                        RECT typingBounds = editorBounds;
                        typingBounds.Right = typingBounds.Left + typingWidth;
                        typingBounds.Bottom = typingBounds.Top + typingHeight;
                        int typingBytes = typingWidth * typingHeight * 4;
                        byte[] typingBaseline = new byte[typingBytes];
                        byte[] typingFrame = new byte[typingBytes];
                        using (ScreenSampler typingSampler = new ScreenSampler(typingWidth, typingHeight))
                        {
                            double typingBegin, typingEnd;
                            bool capturedBaseline = Sample(process, window, typingBounds, true, typingSampler, typingBaseline,
                                "typing-before", watch, baseline, events, out typingBegin, out typingEnd) == null;
                            if (!capturedBaseline)
                            {
                                metrics["typingSkipped"] = "editor-capture-failed";
                                metrics["typingValid"] = false;
                                AddEvent(events, "typing-skipped", watch, baseline, Extra("reason", "editor-capture-failed"));
                            }
                            else
                            {
                                FrameAnalyzer typingAnalyzer = new FrameAnalyzer(typingWidth, typingHeight);
                                FrameStats typingStats = new FrameStats();
                                int inputSize = Marshal.SizeOf(typeof(INPUT));
                                metrics["inputSize"] = inputSize;
                                metrics["typingSampleWidth"] = typingWidth;
                                metrics["typingSampleHeight"] = typingHeight;
                                string originalText = EditorText(editor);
                                bool safe = originalText != null && !originalText.Contains("zzz")
                                    && (originalText.Contains("\u542f\u52a8\u6d4b\u901f\u6837\u672c") || originalText.Contains("Startup benchmark line:"))
                                    && CountOwnedPoints(window, processId, typingBounds) == 5 && targetReady();
                                double typingStart = Now(watch);
                                bool sent = safe && inputSize == 40 && SendAsciiZThree() && targetReady();
                                AddEvent(events, "typing-start", watch, baseline, Extra(
                                    "keys", "z,z,z",
                                    "editor", new int[] { typingBounds.Left, typingBounds.Top, typingWidth, typingHeight },
                                    "focusedName", focusedName,
                                    "focusedType", focusedType,
                                    "inputSize", inputSize));
                                if (!sent)
                                {
                                    int lastError = Marshal.GetLastWin32Error();
                                    metrics["typingSkipped"] = inputSize == 40 ? "input-not-sent" : "input-struct-size";
                                    metrics["typingValid"] = false;
                                    AddEvent(events, "typing-skipped", watch, baseline, Extra(
                                        "reason", inputSize == 40 ? "input-not-sent" : "input-struct-size",
                                        "inputSize", inputSize,
                                        "lastError", lastError,
                                        "note", "foreground/focus changed or SendInput rejected the INPUT array; no retry"));
                                }
                                else
                                {
                                    if (capture)
                                    {
                                        SaveSample(evidence, evidenceDirectory, "typing-before.bmp", typingWidth, typingHeight, typingBaseline, Delta(typingStart, baseline));
                                    }
                                    double typingVisible = -1.0;
                                    double typingLower = -1.0;
                                    double typingUpper = -1.0;
                                    double typingDeadline = Now(watch) + TYPING_TIMEOUT_MS;
                                    double previousEnd = typingStart;
                                    while (Now(watch) < typingDeadline)
                                    {
                                        if (!targetReady()) { foregroundLost = true; break; }
                                        double frameStart, frameEnd;
                                        if (Sample(process, window, typingBounds, true, typingSampler, typingFrame,
                                            "typing-after", watch, baseline, events, out frameStart, out frameEnd) != null || !targetReady()) break;
                                        typingAnalyzer.Analyze(typingFrame, typingBaseline, null, out typingStats);
                                        bool glyphSized = typingStats.ChangedWidth >= 4 && typingStats.ChangedHeight >= 4;
                                        if (typingStats.ChangedBaseline >= TYPING_CHANGED_MIN && glyphSized
                                            && (EditorText(editor) ?? "").Contains("zzz"))
                                        {
                                            typingLower = previousEnd;
                                            typingUpper = frameEnd;
                                            typingVisible = frameEnd;
                                            AddEvent(events, "typing-visible", watch, baseline, Extra(
                                                "changed", typingStats.ChangedBaseline,
                                                "mean", Math.Round(typingStats.MeanBaseline, 3),
                                                "changedWidth", typingStats.ChangedWidth,
                                                "changedHeight", typingStats.ChangedHeight,
                                                "lower", Delta(typingLower, baseline),
                                                "upper", Delta(typingUpper, baseline)));
                                            if (capture)
                                            {
                                                SaveSample(evidence, evidenceDirectory, "typing-after.bmp", typingWidth, typingHeight, typingFrame, Delta(frameEnd, baseline));
                                            }
                                            break;
                                        }
                                        previousEnd = frameEnd;
                                        Thread.Sleep(1);
                                    }
                                    metrics["typingVisibleMs"] = Maybe(Delta(typingVisible, baseline), typingVisible >= 0.0);
                                    metrics["typingLowerMs"] = Maybe(Delta(typingLower, baseline), typingLower >= 0.0);
                                    metrics["typingUpperMs"] = Maybe(Delta(typingUpper, baseline), typingUpper >= 0.0);
                                    metrics["typingValid"] = typingVisible >= 0.0;
                                    metrics["typingChangedPixels"] = typingStats.ChangedBaseline;
                                    metrics["typingChangedWidth"] = typingStats.ChangedWidth;
                                    metrics["typingChangedHeight"] = typingStats.ChangedHeight;
                                    if (typingVisible < 0.0)
                                    {
                                        metrics["typingSkipped"] = "no-glyph-pixel-change";
                                        AddEvent(events, "typing-no-pixel", watch, baseline, Extra(
                                            "changed", typingStats.ChangedBaseline,
                                            "changedWidth", typingStats.ChangedWidth,
                                            "changedHeight", typingStats.ChangedHeight,
                                            "note", "caret-only or no change is not accepted"));
                                    }
                                    bool undo = !foregroundLost && typingVisible >= 0.0 && (EditorText(editor) ?? "").Contains("zzz")
                                        && CountOwnedPoints(window, processId, typingBounds) == 5 && targetReady();
                                    if (undo)
                                    {
                                        bool undone = SendControlZ() && targetReady();
                                        if (undone) Thread.Sleep(120);
                                        bool capturedUndo = undone && targetReady() && typingSampler.Capture(typingBounds, typingFrame);
                                        if (undone && capturedUndo)
                                        {
                                            typingAnalyzer.Analyze(typingFrame, typingBaseline, null, out typingStats);
                                            metrics["undoRestored"] = EditorText(editor) == originalText && targetReady();
                                            AddEvent(events, "typing-undo", watch, baseline, Extra("restored", metrics["undoRestored"], "changed", typingStats.ChangedBaseline));
                                        }
                                        else
                                        {
                                            metrics["undoRestored"] = false;
                                            AddEvent(events, "typing-undo", watch, baseline, Extra("restored", false, "sent", undone, "captured", capturedUndo));
                                        }
                                    }
                                    else
                                    {
                                        metrics["undoRestored"] = false;
                                        AddEvent(events, "typing-undo", watch, baseline, Extra("restored", false, "skipped", "focus-foreground-or-text-changed"));
                                    }
                                    if (!(bool)metrics["undoRestored"])
                                    {
                                        metrics["typingValid"] = false;
                                        metrics["typingSkipped"] = "focus-lost-or-undo-unconfirmed";
                                    }
                                }
                            }
                        }
                    }
                    else
                    {
                        metrics["typingSkipped"] = "editor-rectangle-unavailable";
                        metrics["typingValid"] = false;
                        AddEvent(events, "typing-skipped", watch, baseline, Extra("reason", "editor-rectangle-unavailable"));
                    }
                }
                else
                {
                    metrics["typingSkipped"] = "disabled";
                    metrics["typingValid"] = false;
                }

                result["editor"] = Extra("name", editorName, "type", editorType);
                result["status"] = status;
            }
            finally
            {
                sampler.Dispose();
            }
        }
        catch (Exception exception)
        {
            error = exception.ToString();
            status = exception is TimeoutException ? "timeout" : "probe-error";
            AddEvent(events, "error", watch, baseline, Extra("message", exception.Message, "type", exception.GetType().Name, "pid", processId));
        }
        finally
        {
            try
            {
                if (processVerified)
                {
                    bool normal = CloseApplication(process, window, watch, baseline, events);
                    metrics["normalClose"] = normal;
                    if (!normal && status == "ok") status = "abnormal-close";
                }
                else if (process != null)
                {
                    AddEvent(events, "unverified-process", watch, baseline, Extra("pid", processId, "note", "path verification failed; this process is not observed or closed by the probe"));
                }
            }
            catch (Exception closeError)
            {
                metrics["normalClose"] = false;
                status = "close-error";
                AddEvent(events, "close-error", watch, baseline, Extra("message", closeError.Message));
            }
            try { if (earlySampler != null) { earlySampler.Dispose(); earlySampler = null; } } catch { }
            try { if (mainSampler != null) { mainSampler.Dispose(); mainSampler = null; } } catch { }
            try { if (launchSampler != null) { launchSampler.Dispose(); launchSampler = null; } } catch { }
            FinalizeEvents(events, baseline);
            metrics["totalMs"] = Delta(Now(watch), baseline);
            metrics["exitCode"] = SafeExitCode(process);
            if (process != null)
            {
                process.Dispose();
                if (process.WatchdogExpired) status = "timeout";
            }
            result["status"] = status;
            result["error"] = error;
            result["metrics"] = metrics;
            result["events"] = events;
            result["evidence"] = evidence;
            result["physicalClick"] = false;
            result["limitations"] = new string[]
            {
                "Baseline is a process-launch or ShellExecuteEx call, not a physical mouse click.",
                "The startup frame is sampled without foreground, but every counted frame requires all 5 WindowFromPoint samples to resolve to that window's root and PID.",
                "Main-window pixel feedback is counted only while the application PID owns the foreground window and the sampled main-window rectangle belongs to that PID.",
                "Capture uses a centered region of at most 640x360 physical pixels. Smaller regions and their original reference use matching pixel centers.",
                "Observation intervals run from the preceding sample start or launch until the current sample ends. A threshold within an interval is unresolved.",
                "Early first-feedback requires the paper/night background plus text/accent pixels of the native startup frame; a mere border or desktop change is not reported or saved.",
                "For the startup frame, the accent bar must be a centered thin horizontal run with text above and below inside the center ROI; this rejects a generic desktop/ZCode frame with similar dark/light colors.",
                "Image files are disabled on shared desktops. Explicit image capture requires a dedicated test desktop.",
                "Window visibility, title, UI Automation names and the busy cursor are cross-checks only, never first visible feedback.",
                "Foreground and editor focus must be acquired naturally. Global input requires an exclusive test desktop.",
                "Typing sends Unicode input only while the foreground test editor owns focus and no modifier is held. A visible change must also be confirmed by the new text in UI Automation."
            };
            try { timeEndPeriod(1); } catch { }
        }
        return result;
    }
}
'@

if ($SelfTest) {
    [StartupVisualProbe]::CheckSampling()
    [Console]::Out.WriteLine('{"event":"selftest","ok":true,"probe":"startup-visual/1"}')
    exit 0
}

if ($CaptureSelfTest -or $ConfigPath) {
    [Console]::Out.WriteLine('{"event":"not-run","ok":false,"probe":"startup-visual/1","reason":"unattributed-desktop-reference","launched":false}')
    exit 2
}

if ($AnalyzeFrame) {
    if (-not [System.IO.File]::Exists($AnalyzeFrame)) {
        [Console]::Out.WriteLine('{"ok":false,"error":"AnalyzeFrame file does not exist"}')
        exit 2
    }
    $analysis = [StartupVisualProbe]::AnalyzeFrame($AnalyzeFrame, $AnalyzeTheme)
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $analysis -Depth 6 -Compress))
    if ($analysis.ok) { exit 0 } else { exit 1 }
}

if (-not $ConfigPath -or -not [System.IO.File]::Exists($ConfigPath)) {
    [Console]::Out.WriteLine('{"event":"probe-error","message":"ConfigPath is missing or does not exist"}')
    exit 2
}

try {
    $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($name in @('INKSTONE_STARTUP_MODE','INKSTONE_STARTUP_TRACE','INKSTONE_STARTUP_ACTIVATE_AFTER_REVEAL','INKSTONE_LEGACY_SNAPSHOT','INKSTONE_QA_ROOT','INKSTONE_QA_PORT')) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
    $appArgs = @()
    if ($config.appArgs) { $appArgs = @($config.appArgs | ForEach-Object { [string]$_ }) }
    $envKeys = @()
    if ($config.envKeys) { $envKeys = @($config.envKeys | ForEach-Object { [string]$_ }) }
    $envValues = @()
    if ($config.envValues) { $envValues = @($config.envValues | ForEach-Object { [string]$_ }) }

    if ($envKeys.Count -ne 2 -or $envValues.Count -ne 2 -or $envKeys[0] -cne 'INKSTONE_USER_DATA' -or $envKeys[1] -cne 'INKSTONE_WORKSPACE' -or !$envValues[0] -or !$envValues[1]) {
        throw 'Expected isolated profile and workspace.'
    }
    [Console]::Out.WriteLine('{"event":"ready","probe":"startup-visual/1"}')
    [Console]::Out.Flush()

    $result = [StartupVisualProbe]::Run(
        [string]$config.exe,
        [string[]]$appArgs,
        [string]$config.cwd,
        [string[]]$envKeys,
        [string[]]$envValues,
        [string]$config.mode,
        [string]$config.evidenceDir,
        [string]$config.runLabel,
        [string]$config.windowClass,
        [string]$config.earlyWindowClass,
        [int]$config.earlyWaitMs,
        [string]$config.expectedTheme,
        [int]$config.timeoutMs,
        [int]$config.visibleTimeoutMs,
        [int]$config.settleMs,
        ($config.typing -is [bool] -and $config.typing),
        ($config.captureEvidence -is [bool] -and $config.captureEvidence),
        ($config.exclusiveDesktop -is [bool] -and $config.exclusiveDesktop),
        [string]$config.linkPath,
        [string]$config.statusPath
    )

    $json = ConvertTo-Json -InputObject $result -Depth 12 -Compress
    if ($config.resultPath) {
        [System.IO.File]::WriteAllText([string]$config.resultPath, $json, [System.Text.UTF8Encoding]::new($false))
    }
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    exit 0
} catch {
    $message = $_.Exception.ToString()
    $failure = @{ event = 'probe-error'; message = $message; probe = 'startup-visual/1' }
    $json = ConvertTo-Json -InputObject $failure -Depth 6 -Compress
    if ($ConfigPath) {
        try {
            $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($config.resultPath) {
                [System.IO.File]::WriteAllText([string]$config.resultPath, $json, [System.Text.UTF8Encoding]::new($false))
            }
        } catch {}
    }
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    exit 1
}
