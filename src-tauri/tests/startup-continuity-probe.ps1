param(
    [string] $Exe = '',
    [string[]] $AppArgs = @(),
    [string] $Output = '',
    [string] $Theme = 'auto',
    [int] $TimeoutMs = 20000,
    [int] $IntervalMs = 4,
    [int] $PostReadyMs = 1800,
    [int] $CloseTimeoutMs = 6000,
    [switch] $NoClose,
    [switch] $NoEvidence,
    [switch] $KeepFixture,
    [switch] $SelfTest,
    [switch] $Benchmark,
    [switch] $DryRun
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
$drawing = [System.Drawing.Bitmap].Assembly.Location
if (-not ([System.Management.Automation.PSTypeName]'StartupContinuityProbe').Type) {
Add-Type -ReferencedAssemblies $drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class StartupContinuityProbe
{
    private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    private const int DWMWA_CLOAKED = 14;
    private const uint SRCCOPY = 0x00CC0020;
    private const uint DIB_RGB_COLORS = 0;
    private const uint WM_CLOSE = 0x0010;
    private const uint GA_ROOT = 2;
    private const uint MONITOR_DEFAULTTONEAREST = 2;
    private const int VREFRESH = 116;
    private const int LOGPIXELSX = 88;
    private const uint SPI_GETWORKAREA = 0x0030;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const int TITLE_HEIGHT_96 = 32;
    private const int MENU_HEIGHT_96 = 28;
    private const int CONTENT_GRID_X = 14;
    private const int CONTENT_GRID_Y = 10;
    private const double INK_LUMA_DELTA = 42.0;

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; public POINT(int x, int y) { X = x; Y = y; } }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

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
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr data);
    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr data);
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
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForSystem();
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("user32.dll")]
    private static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFO info);
    [DllImport("user32.dll")]
    private static extern bool SystemParametersInfo(uint action, uint param, ref RECT value, uint winIni);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out RECT value, int size);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO info, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32.dll")]
    private static extern bool BitBlt(IntPtr destination, int x, int y, int width, int height, IntPtr source, int sourceX, int sourceY, uint operation);
    [DllImport("gdi32.dll")]
    private static extern uint GetPixel(IntPtr dc, int x, int y);
    [DllImport("gdi32.dll")]
    private static extern int GetDeviceCaps(IntPtr dc, int index);
    [DllImport("winmm.dll")]
    private static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")]
    private static extern uint timeEndPeriod(uint period);

    private sealed class CapturedFrame : IDisposable
    {
        public int Width;
        public int Height;
        public byte[] Pixels;
        public bool UsedGetPixel;
        private IntPtr dc = IntPtr.Zero;
        private IntPtr bitmap = IntPtr.Zero;
        private IntPtr oldBitmap = IntPtr.Zero;
        private IntPtr bits = IntPtr.Zero;

        private void ReleaseBitmap()
        {
            if (dc != IntPtr.Zero && oldBitmap != IntPtr.Zero) SelectObject(dc, oldBitmap);
            oldBitmap = IntPtr.Zero;
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            bitmap = IntPtr.Zero;
            bits = IntPtr.Zero;
            Width = 0;
            Height = 0;
            Pixels = null;
        }

        public bool Capture(IntPtr screen, int x, int y, int width, int height)
        {
            UsedGetPixel = false;
            if (width <= 0 || height <= 0) return false;
            if (dc == IntPtr.Zero) dc = CreateCompatibleDC(screen);
            if (dc == IntPtr.Zero) return false;
            if (width != Width || height != Height)
            {
                ReleaseBitmap();
                BITMAPINFO info = new BITMAPINFO();
                info.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                info.bmiHeader.biWidth = width;
                info.bmiHeader.biHeight = -height;
                info.bmiHeader.biPlanes = 1;
                info.bmiHeader.biBitCount = 32;
                info.bmiHeader.biCompression = 0;
                bitmap = CreateDIBSection(screen, ref info, DIB_RGB_COLORS, out bits, IntPtr.Zero, 0);
                if (bitmap == IntPtr.Zero) return false;
                oldBitmap = SelectObject(dc, bitmap);
                Width = width;
                Height = height;
                Pixels = new byte[width * height * 4];
            }
            if (BitBlt(dc, 0, 0, width, height, screen, x, y, SRCCOPY))
            {
                Marshal.Copy(bits, Pixels, 0, Pixels.Length);
                return true;
            }
            UsedGetPixel = true;
            for (int row = 0; row < height; row++)
            {
                int offset = row * width * 4;
                for (int column = 0; column < width; column++)
                {
                    uint color = GetPixel(screen, x + column, y + row);
                    if (color == 0xFFFFFFFF) return false;
                    int index = offset + column * 4;
                    Pixels[index] = (byte)(color & 0xFF);
                    Pixels[index + 1] = (byte)((color >> 8) & 0xFF);
                    Pixels[index + 2] = (byte)((color >> 16) & 0xFF);
                    Pixels[index + 3] = 255;
                }
            }
            return true;
        }

        public void Dispose()
        {
            ReleaseBitmap();
            if (dc != IntPtr.Zero) DeleteDC(dc);
            dc = IntPtr.Zero;
        }
    }

    private sealed class Stats
    {
        public int Count;
        public double MeanR;
        public double MeanG;
        public double MeanB;
        public double MeanLuma;
        public double StdLuma;
        public double Paper;
        public double Dark;
        public double White;
        public double Black;
        public double Other;
        public double Edge;
        public double Ink;
        public double Grid;
        public int GridX;
        public int GridY;
        public string Background = "none";

        public static Stats Compute(byte[] pixels, int width, int height)
        {
            return ComputeSubset(pixels, width, height, 0, 0, width, height);
        }

        public static Stats ComputeSubset(byte[] pixels, int sourceWidth, int sourceHeight, int offsetX, int offsetY, int width, int height)
        {
            Stats stats = new Stats();
            if (pixels == null || sourceWidth <= 0 || sourceHeight <= 0) return stats;
            offsetX = Math.Max(0, Math.Min(offsetX, sourceWidth - 1));
            offsetY = Math.Max(0, Math.Min(offsetY, sourceHeight - 1));
            width = Math.Max(0, Math.Min(width, sourceWidth - offsetX));
            height = Math.Max(0, Math.Min(height, sourceHeight - offsetY));
            if (width <= 0 || height <= 0) return stats;
            int stepX = Math.Max(1, (int)Math.Ceiling(width / 240.0));
            int stepY = Math.Max(1, (int)Math.Ceiling(height / 160.0));
            int gridX = Math.Max(4, Math.Min(CONTENT_GRID_X, Math.Max(4, width / 80)));
            int gridY = Math.Max(3, Math.Min(CONTENT_GRID_Y, Math.Max(3, height / 80)));
            long sumR = 0, sumG = 0, sumB = 0;
            double sumLuma = 0.0, sumLumaSq = 0.0;
            int paper = 0, dark = 0, white = 0, black = 0;
            for (int y = 0; y < height; y += stepY)
            {
                int row = (offsetY + y) * sourceWidth + offsetX;
                for (int x = 0; x < width; x += stepX)
                {
                    int index = (row + x) * 4;
                    int b = pixels[index];
                    int g = pixels[index + 1];
                    int r = pixels[index + 2];
                    sumR += r;
                    sumG += g;
                    sumB += b;
                    double luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    sumLuma += luma;
                    sumLumaSq += luma * luma;
                    bool isWhite = r >= 254 && g >= 254 && b >= 254;
                    if (isWhite)
                    {
                        white++;
                    }
                    else if (Math.Abs(r - 253) <= 4 && Math.Abs(g - 252) <= 4 && Math.Abs(b - 249) <= 5)
                    {
                        paper++;
                    }
                    else if (Math.Abs(r - 32) <= 6 && Math.Abs(g - 36) <= 6 && Math.Abs(b - 34) <= 6)
                    {
                        dark++;
                    }
                    else if (r < 12 && g < 12 && b < 12)
                    {
                        black++;
                    }
                    stats.Count++;
                }
            }
            if (stats.Count == 0) return stats;
            stats.MeanR = (double)sumR / stats.Count;
            stats.MeanG = (double)sumG / stats.Count;
            stats.MeanB = (double)sumB / stats.Count;
            stats.MeanLuma = sumLuma / stats.Count;
            double variance = sumLumaSq / stats.Count - stats.MeanLuma * stats.MeanLuma;
            stats.StdLuma = variance > 0.0 ? Math.Sqrt(variance) : 0.0;
            stats.Paper = (double)paper / stats.Count;
            stats.Dark = (double)dark / stats.Count;
            stats.White = (double)white / stats.Count;
            stats.Black = (double)black / stats.Count;
            stats.Other = Math.Max(0.0, 1.0 - stats.Paper - stats.Dark - stats.White - stats.Black);
            bool[] cells = new bool[gridX * gridY];
            int ink = 0, edge = 0, occupied = 0;
            for (int y = 0; y < height; y += stepY)
            {
                int row = (offsetY + y) * sourceWidth + offsetX;
                int cellY = Math.Min(gridY - 1, y * gridY / height);
                for (int x = 0; x < width; x += stepX)
                {
                    int index = (row + x) * 4;
                    double luma = 0.2126 * pixels[index + 2] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index];
                    if (Math.Abs(luma - stats.MeanLuma) > INK_LUMA_DELTA)
                    {
                        ink++;
                        int cellX = Math.Min(gridX - 1, x * gridX / width);
                        int cell = cellY * gridX + cellX;
                        if (!cells[cell])
                        {
                            cells[cell] = true;
                            occupied++;
                        }
                    }
                    if (x + stepX < width)
                    {
                        int next = index + stepX * 4;
                        double other = 0.2126 * pixels[next + 2] + 0.7152 * pixels[next + 1] + 0.0722 * pixels[next];
                        if (Math.Abs(luma - other) > 18.0) edge++;
                    }
                    if (y + stepY < height)
                    {
                        int next = index + stepY * sourceWidth * 4;
                        double other = 0.2126 * pixels[next + 2] + 0.7152 * pixels[next + 1] + 0.0722 * pixels[next];
                        if (Math.Abs(luma - other) > 18.0) edge++;
                    }
                }
            }
            stats.Ink = (double)ink / stats.Count;
            stats.GridX = gridX;
            stats.GridY = gridY;
            stats.Grid = (double)occupied / cells.Length;
            stats.Edge = (double)edge / (stats.Count * 2.0);
            return stats;
        }
    }

    private sealed class WinInfo
    {
        public IntPtr Hwnd;
        public int Pid;
        public string ClassName = "";
        public string Title = "";
        public RECT Rect;
        public RECT Extended;
        public bool Visible;
        public bool Cloaked;
    }

    private sealed class Region
    {
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public string Anchor = "";
        public bool Clamped;
    }

    private sealed class FrameGeometry
    {
        public RECT Window;
        public RECT Capture;
        public bool Main;
        public bool Clipped;
        public bool TopAvailable;
        public int ScalePercent;
        public Region Full = new Region();
        public Region Title = new Region();
        public Region Menu = new Region();
        public Region Content = new Region();
    }

    private sealed class PendingEvidence
    {
        public string Name = "";
        public byte[] Pixels;
        public int Width;
        public int Height;
        public bool Window;
        public RECT Rect;
        public List<string> Owner;
    }

    public static Dictionary<string,object> SelfTest()
    {
        List<Dictionary<string,object>> checks = new List<Dictionary<string,object>>();
        bool ok = true;
        ok &= Check(checks, "paper", ClassifyFractions(0.9, 0.0, 0.0, 0.0, true, "Tauri Window"), "paper");
        ok &= Check(checks, "dark", ClassifyFractions(0.0, 0.9, 0.0, 0.0, true, "Tauri Window"), "dark");
        ok &= Check(checks, "white", ClassifyFractions(0.0, 0.0, 0.9, 0.0, true, "Tauri Window"), "white");
        ok &= Check(checks, "desktop", ClassifyFractions(0.0, 0.0, 0.0, 0.0, false, "WorkerW"), "desktop");
        ok &= Check(checks, "occluded", ClassifyFractions(0.0, 0.0, 0.0, 0.0, false, "Notepad"), "occluded");
        ok &= Check(checks, "content-main", ContentVerdict(true, "paper", 0.020, 0.020, 0.030, 0.030, 0.030, 0.010, 0.50, 0.40, true), "main-content");
        ok &= Check(checks, "content-no-top", ContentVerdict(true, "dark", 0.0, 0.0, 0.0, 0.0, 0.030, 0.010, 0.45, 0.40, false), "main-content");
        ok &= Check(checks, "content-bootstrap", ContentVerdict(true, "paper", 0.020, 0.020, 0.030, 0.030, 0.0005, 0.0003, 0.02, 0.05, true), "bootstrap");
        ok &= Check(checks, "content-empty", ContentVerdict(true, "paper", 0.0001, 0.0001, 0.0001, 0.0001, 0.0, 0.0, 0.0, 0.0, true), "empty");
        ok &= Check(checks, "content-splash", ContentVerdict(false, "paper", 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, false), "splash");
        ok &= Check(checks, "pixels-paper-main", SyntheticVerdict(false, true), "main-content");
        ok &= Check(checks, "pixels-dark-main", SyntheticVerdict(true, true), "main-content");
        ok &= Check(checks, "pixels-paper-bootstrap", SyntheticVerdict(false, false), "bootstrap");
        ok &= Check(checks, "pixels-dark-bootstrap", SyntheticVerdict(true, false), "bootstrap");
        RECT window = new RECT();
        window.Left = 0;
        window.Top = 0;
        window.Right = 1440;
        window.Bottom = 960;
        RECT screen = new RECT();
        screen.Left = 0;
        screen.Top = 0;
        screen.Right = 2560;
        screen.Bottom = 1600;
        FrameGeometry geometry = BuildGeometry(window, 96, true, screen);
        ok &= Check(checks, "geometry-title-menu", geometry.Title.Height + "/" + geometry.Menu.Height + "/" + geometry.Content.Height, "32/28/631");
        ok &= Check(checks, "geometry-splash", BuildGeometry(window, 96, false, screen).Content.Height.ToString(), "960");
        Dictionary<string,object> result = new Dictionary<string,object>();
        result["probe"] = "startup-continuity/1";
        result["features"] = new string[] { "full-window", "title-menu-content", "main-content-vs-bootstrap", "main-overlay-arm", "auto-theme-compat" };
        result["compiled"] = true;
        result["ok"] = ok;
        result["checks"] = checks;
        result["environment"] = EnvironmentInfo();
        return result;
    }

    private static string SyntheticVerdict(bool dark, bool main)
    {
        int width = 800, height = 600;
        byte[] pixels = new byte[width * height * 4];
        for (int y = 0; y < height; y++) for (int x = 0; x < width; x++)
        {
            bool mark = y < 60 ? (y % 15 < 3 && x % 50 < 25)
                : main ? (y % 28 < 5 && x % 80 < 40) : (y >= 300 && y < 304 && x >= 350 && x < 450);
            int i = (y * width + x) * 4;
            pixels[i] = (byte)(mark ? (dark ? 220 : 40) : (dark ? 34 : 249));
            pixels[i + 1] = (byte)(mark ? (dark ? 225 : 40) : (dark ? 36 : 252));
            pixels[i + 2] = (byte)(mark ? (dark ? 225 : 40) : (dark ? 32 : 253));
        }
        Stats full = Stats.Compute(pixels, width, height);
        Stats title = Stats.ComputeSubset(pixels, width, height, 0, 0, width, 32);
        Stats menu = Stats.ComputeSubset(pixels, width, height, 0, 32, width, 28);
        Stats body = Stats.ComputeSubset(pixels, width, height, 0, 60, width, height - 60);
        string cls = Classify(full, true, "Tauri Window");
        return ContentVerdict(true, cls, title.Ink, title.Edge, menu.Ink, menu.Edge, body.Ink, body.Edge, body.Grid, full.Grid, true);
    }

    private static bool Check(List<Dictionary<string,object>> checks, string name, string actual, string expected)
    {
        bool ok = actual == expected;
        Dictionary<string,object> check = new Dictionary<string,object>();
        check["name"] = name;
        check["expected"] = expected;
        check["actual"] = actual;
        check["ok"] = ok;
        checks.Add(check);
        return ok;
    }

    public static Dictionary<string,object> EnvironmentInfo()
    {
        IntPtr previous = IntPtr.Zero;
        try { previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try
        {
            int width = GetSystemMetrics(0);
            int height = GetSystemMetrics(1);
            IntPtr screen = GetDC(IntPtr.Zero);
            int refresh = 0;
            int dpi = 0;
            try
            {
                if (screen != IntPtr.Zero)
                {
                    refresh = GetDeviceCaps(screen, VREFRESH);
                    dpi = GetDeviceCaps(screen, LOGPIXELSX);
                }
            }
            finally
            {
                if (screen != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screen);
            }
            RECT work = WorkArea(IntPtr.Zero);
            Dictionary<string,object> result = new Dictionary<string,object>();
            result["screenWidth"] = width;
            result["screenHeight"] = height;
            result["refreshHz"] = refresh > 1 ? refresh : 60;
            result["dpi"] = dpi > 0 ? dpi : 96;
            result["workArea"] = new int[] { work.Left, work.Top, work.Right - work.Left, work.Bottom - work.Top };
            return result;
        }
        finally
        {
            if (previous != IntPtr.Zero) { try { SetThreadDpiAwarenessContext(previous); } catch { } }
        }
    }

    public static Dictionary<string,object> Benchmark(int iterations, int requestedIntervalMs)
    {
        if (iterations < 1) iterations = 1;
        IntPtr previous = IntPtr.Zero;
        IntPtr screen = IntPtr.Zero;
        CapturedFrame frame = new CapturedFrame();
        try
        {
            try { previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
            screen = GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) throw new Exception("GetDC for the desktop failed.");
            int refresh = GetDeviceCaps(screen, VREFRESH);
            if (refresh < 2) refresh = 60;
            int requested = requestedIntervalMs > 0 ? requestedIntervalMs : 8;
            int target = Math.Min(requested, Math.Max(4, (int)Math.Floor(1000.0 / refresh)));
            RECT work = WorkArea(IntPtr.Zero);
            int dpi = SafeDpiForSystem();
            if (dpi < 48) dpi = 96;
            double scale = dpi / 96.0;
            int centerX = work.Left + (work.Right - work.Left) / 2;
            int centerY = work.Top + (work.Bottom - work.Top) / 2;
            Region large = BuildRegion(centerX, centerY, (int)Math.Round(640.0 * scale), (int)Math.Round(360.0 * scale), work, "work-area-center");
            Region hint = BuildRegion(centerX, centerY, (int)Math.Round(240.0 * scale), (int)Math.Round(150.0 * scale), work, "work-area-center");
            int hintOffsetX = hint.X - large.X;
            int hintOffsetY = hint.Y - large.Y;
            timeBeginPeriod(1);
            bool ok = true;
            for (int warmup = 0; warmup < 5; warmup++)
            {
                if (!frame.Capture(screen, large.X, large.Y, large.Width, large.Height)) ok = false;
                if (ok)
                {
                    Stats.ComputeSubset(frame.Pixels, frame.Width, frame.Height, 0, 0, large.Width, large.Height);
                    Stats.ComputeSubset(frame.Pixels, frame.Width, frame.Height, hintOffsetX, hintOffsetY, hint.Width, hint.Height);
                }
            }
            List<double> values = new List<double>();
            List<double> captureValues = new List<double>();
            List<double> statValues = new List<double>();
            for (int iteration = 0; iteration < iterations; iteration++)
            {
                long start = NowMs();
                bool captured = frame.Capture(screen, large.X, large.Y, large.Width, large.Height);
                long afterCapture = NowMs();
                if (captured)
                {
                    Stats.ComputeSubset(frame.Pixels, frame.Width, frame.Height, 0, 0, large.Width, large.Height);
                    Stats.ComputeSubset(frame.Pixels, frame.Width, frame.Height, hintOffsetX, hintOffsetY, hint.Width, hint.Height);
                }
                else ok = false;
                long end = NowMs();
                values.Add(end - start);
                captureValues.Add(afterCapture - start);
                statValues.Add(end - afterCapture);
            }
            values.Sort();
            captureValues.Sort();
            statValues.Sort();
            Dictionary<string,object> result = new Dictionary<string,object>();
            result["probe"] = "startup-continuity/1";
            result["benchmark"] = true;
            result["ok"] = ok;
            result["iterations"] = iterations;
            result["refreshHz"] = refresh;
            result["oneRefreshMs"] = Math.Round(1000.0 / refresh, 2);
            result["requestedIntervalMs"] = requested;
            result["targetIntervalMs"] = target;
            result["region"] = new int[] { large.X, large.Y, large.Width, large.Height };
            result["hintRegion"] = new int[] { hint.X, hint.Y, hint.Width, hint.Height };
            result["minMs"] = values.Count > 0 ? Math.Round(values[0], 2) : 0;
            result["medianMs"] = values.Count > 0 ? Math.Round(values[values.Count / 2], 2) : 0;
            result["p95Ms"] = values.Count > 0 ? Math.Round(values[Math.Min(values.Count - 1, (int)Math.Ceiling(values.Count * 0.95) - 1)], 2) : 0;
            result["maxMs"] = values.Count > 0 ? Math.Round(values[values.Count - 1], 2) : 0;
            result["captureMedianMs"] = captureValues.Count > 0 ? Math.Round(captureValues[captureValues.Count / 2], 2) : 0;
            result["captureP95Ms"] = captureValues.Count > 0 ? Math.Round(captureValues[Math.Min(captureValues.Count - 1, (int)Math.Ceiling(captureValues.Count * 0.95) - 1)], 2) : 0;
            result["statsMedianMs"] = statValues.Count > 0 ? Math.Round(statValues[statValues.Count / 2], 2) : 0;
            result["statsP95Ms"] = statValues.Count > 0 ? Math.Round(statValues[Math.Min(statValues.Count - 1, (int)Math.Ceiling(statValues.Count * 0.95) - 1)], 2) : 0;
            result["overTarget"] = CountOver(values, target);
            result["overOneRefresh"] = CountOver(values, 1000.0 / refresh);
            result["environment"] = EnvironmentInfo();
            return result;
        }
        catch (Exception exception)
        {
            Dictionary<string,object> result = new Dictionary<string,object>();
            result["probe"] = "startup-continuity/1";
            result["benchmark"] = true;
            result["ok"] = false;
            result["error"] = exception.ToString();
            return result;
        }
        finally
        {
            try { frame.Dispose(); } catch { }
            try { timeEndPeriod(1); } catch { }
            if (screen != IntPtr.Zero) { try { ReleaseDC(IntPtr.Zero, screen); } catch { } }
            if (previous != IntPtr.Zero) { try { SetThreadDpiAwarenessContext(previous); } catch { } }
        }
    }

    private static long NowMs()
    {
        return (long)Math.Round(Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency);
    }

    public static Dictionary<string,object> Run(
        string exe, string[] appArgs, string cwd, string profile, string workspace,
        string evidenceDir, string expectedTheme, int timeoutMs, int intervalMs,
        int postReadyMs, int closeTimeoutMs, bool captureEvidence, bool noClose)
    {
        Dictionary<string,object> result = new Dictionary<string,object>();
        List<Dictionary<string,object>> samples = new List<Dictionary<string,object>>();
        List<Dictionary<string,object>> violations = new List<Dictionary<string,object>>();
        List<Dictionary<string,object>> warnings = new List<Dictionary<string,object>>();
        List<Dictionary<string,object>> windowChanges = new List<Dictionary<string,object>>();
        List<Dictionary<string,object>> events = new List<Dictionary<string,object>>();
        List<string> evidence = new List<string>();
        List<PendingEvidence> pendingEvidence = new List<PendingEvidence>();
        List<double> gaps = new List<double>();
        List<double> captures = new List<double>();
        Dictionary<string,object> metrics = new Dictionary<string,object>();
        Stopwatch watch = Stopwatch.StartNew();
        DateTimeOffset startedAt = DateTimeOffset.UtcNow;
        IntPtr previousDpi = IntPtr.Zero;
        IntPtr screen = IntPtr.Zero;
        CapturedFrame largeFrame = new CapturedFrame();
        CapturedFrame fullFrame = new CapturedFrame();
        Process process = null;
        int targetPid = 0;
        bool processVerified = false;
        string processPath = "";
        string status = "ok";
        string error = "";
        string cleanup = "not-needed";
        bool timedOut = false;
        bool processExited = false;
        bool mainReady = false;
        string mainReadyBasis = "";
        string expected = expectedTheme;
        string detectedTheme = "";
        string firstClass = "";
        string lastClass = "";
        string firstPhaseClass = "";
        string lastPhaseClass = "";
        string lastBadKind = "";
        string lastWindowSignature = null;
        string lastForeground = "";
        string lastAnchor = "";
        string mainClass = "";
        string webviewChildClassFirst = "";
        long firstOwned = -1;
        long firstApp = -1;
        long firstStable = -1;
        long startupFirst = -1;
        long startupLast = -1;
        long mainFirst = -1;
        long nativeShellFirst = -1;
        long webviewChildFirst = -1;
        long mainContentFirst = -1;
        long mainOverlayFirst = -1;
        long mainReadyMs = -1;
        long continuityStart = -1;
        long lastSample = -1;
        long handoffStart = -1;
        long uncoveredStart = -1;
        long badStart = -1;
        long maxGap = 0;
        long maxUncoveredGap = 0;
        int uncoveredGaps = 0;
        int desktopSamples = 0;
        int whiteSamples = 0;
        int blackSamples = 0;
        int rawDesktopSamples = 0;
        int rawWhiteSamples = 0;
        int rawBlackSamples = 0;
        int sampleFailures = 0;
        int bitbltFallbacks = 0;
        int startupCount = 0;
        int mainCount = 0;
        int fullCaptureFailures = 0;
        int clippedMainSamples = 0;
        int bootstrapSamples = 0;
        int emptyMainSamples = 0;
        int topPaintFailures = 0;
        int foregroundChanges = 0;
        int sampleIndex = 0;
        long nextTick = 0;
        bool firstAppSaved = false;
        bool firstStableSaved = false;
        bool mainFirstSaved = false;
        bool mainContentSaved = false;
        bool nativeShellSaved = false;
        bool webviewSaved = false;
        bool mainReadySaved = false;
        long lastGapWarning = -1000;
        long evidenceFlushMs = 0;
        int evidencePendingCount = 0;
        Stats firstStats = null;
        Stats firstAppStats = null;
        Stats lastStats = null;
        long startedTicks = watch.ElapsedTicks;

        try
        {
            try { previousDpi = SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
            screen = GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) throw new Exception("GetDC for the desktop failed.");
            int refresh = GetDeviceCaps(screen, VREFRESH);
            if (refresh < 2) refresh = 60;
            int requested = intervalMs > 0 ? intervalMs : 8;
            int interval = Math.Min(requested, Math.Max(4, (int)Math.Floor(1000.0 / refresh)));
            if (interval < 1) interval = 1;
            timeBeginPeriod(1);
            metrics["refreshHz"] = refresh;
            metrics["refreshIntervalMs"] = Math.Round(1000.0 / refresh, 2);
            metrics["requestedIntervalMs"] = requested;
            metrics["sampleIntervalTargetMs"] = interval;
            metrics["screenWidth"] = GetSystemMetrics(0);
            metrics["screenHeight"] = GetSystemMetrics(1);

            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = exe;
            start.Arguments = JoinArguments(appArgs);
            start.WorkingDirectory = cwd;
            start.UseShellExecute = false;
            start.CreateNoWindow = false;
            start.EnvironmentVariables["INKSTONE_USER_DATA"] = profile;
            start.EnvironmentVariables["INKSTONE_WORKSPACE"] = workspace;
            string[] forbidden = new string[] {
                "INKSTONE_LEGACY_SNAPSHOT", "INKSTONE_QA_ROOT", "INKSTONE_QA_PORT",
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "WEBVIEW2_USER_DATA_FOLDER",
                "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
                "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER"
            };
            for (int index = 0; index < forbidden.Length; index++) start.EnvironmentVariables.Remove(forbidden[index]);

            process = new Process();
            process.StartInfo = start;
            process.Start();
            targetPid = process.Id;
            metrics["pid"] = targetPid;
            metrics["processStartReturnedMs"] = Now(watch);
            for (int attempt = 0; attempt < 10; attempt++)
            {
                try { processPath = process.MainModule.FileName; } catch { processPath = ""; }
                if (!String.IsNullOrEmpty(processPath)) break;
                Thread.Sleep(20);
            }
            processVerified = SamePath(processPath, exe);
            metrics["processPathVerified"] = processVerified;
            metrics["processPath"] = processPath;
            if (!processVerified)
            {
                Dictionary<string,object> warning = new Dictionary<string,object>();
                warning["kind"] = "process-path-unverified";
                warning["tMs"] = Now(watch);
                warning["expected"] = exe;
                warning["actual"] = processPath;
                warnings.Add(warning);
                AddEvent(events, Now(watch), "process-unverified", processPath);
            }
            else
            {
                AddEvent(events, Now(watch), "process-verified", processPath);
            }

            while (true)
            {
                long t = Now(watch);
                if (t >= timeoutMs) { timedOut = true; break; }
                if (process.HasExited)
                {
                    processExited = true;
                    metrics["exitCode"] = SafeExit(process);
                    AddEvent(events, t, "process-exited", "code=" + SafeExit(process));
                    break;
                }

                List<WinInfo> windows = EnumerateTargetWindows(targetPid);
                bool startupVisible = false;
                bool mainVisible = false;
                string webviewChildClass = "";
                WinInfo anchor = null;
                WinInfo startupWindow = null;
                WinInfo mainWindow = null;
                for (int index = 0; index < windows.Count; index++)
                {
                    WinInfo info = windows[index];
                    if (!info.Visible || info.Cloaked) continue;
                    if (info.ClassName == "InkstoneStartupFrame") { startupVisible = true; startupWindow = info; }
                    else if (info.ClassName == "Tauri Window" || info.ClassName == "InkstoneNativeMainProbe") { mainVisible = true; mainWindow = info; }
                }
                if (mainWindow != null) anchor = mainWindow;
                else if (startupWindow != null) anchor = startupWindow;
                if (startupVisible)
                {
                    startupCount++;
                    if (startupFirst < 0) { startupFirst = t; AddEvent(events, t, "startup-visible", startupWindow.Title); }
                    startupLast = t;
                }
                if (mainVisible)
                {
                    mainCount++;
                    if (mainFirst < 0) { mainFirst = t; AddEvent(events, t, "main-visible", mainWindow.Title); }
                    if (mainClass == "") mainClass = mainWindow.ClassName;
                    if (mainWindow.ClassName == "InkstoneNativeMainProbe" && nativeShellFirst < 0)
                    {
                        nativeShellFirst = t;
                        AddEvent(events, t, "native-shell", mainWindow.Title);
                    }
                    webviewChildClass = FindWebViewChild(mainWindow.Hwnd);
                    if (webviewChildClass != "" && webviewChildFirst < 0)
                    {
                        webviewChildFirst = t;
                        webviewChildClassFirst = webviewChildClass;
                        AddEvent(events, t, "webview-child", webviewChildClass);
                    }
                }

                string foregroundClass;
                int foregroundPid;
                Foreground(out foregroundClass, out foregroundPid);
                string foregroundSignature = foregroundPid + ":" + foregroundClass;
                if (foregroundSignature != lastForeground)
                {
                    if (lastForeground != "") foregroundChanges++;
                    lastForeground = foregroundSignature;
                    AddEvent(events, t, "foreground", foregroundSignature);
                }

                string windowSignature = WindowSignature(windows);
                if (lastWindowSignature == null || windowSignature != lastWindowSignature)
                {
                    AddWindowChange(windowChanges, t, windowSignature, windows, foregroundClass, foregroundPid);
                    lastWindowSignature = windowSignature;
                }

                RECT work = WorkArea(anchor != null ? anchor.Hwnd : IntPtr.Zero);
                RECT bounds;
                int centerX;
                int centerY;
                string anchorSource;
                if (anchor != null)
                {
                    bounds = ExtendedBounds(anchor);
                    if (bounds.Right <= bounds.Left || bounds.Bottom <= bounds.Top) bounds = work;
                    int workX = work.Left + (work.Right - work.Left) / 2;
                    int workY = work.Top + (work.Bottom - work.Top) / 2;
                    if (Contains(bounds, workX, workY))
                    {
                        centerX = workX;
                        centerY = workY;
                        anchorSource = "work-area-center";
                    }
                    else
                    {
                        centerX = bounds.Left + (bounds.Right - bounds.Left) / 2;
                        centerY = bounds.Top + (bounds.Bottom - bounds.Top) / 2;
                        anchorSource = "window-center";
                    }
                }
                else
                {
                    bounds = work;
                    centerX = work.Left + (work.Right - work.Left) / 2;
                    centerY = work.Top + (work.Bottom - work.Top) / 2;
                    anchorSource = "work-area-center";
                }
                int dpi = anchor != null ? SafeDpiForWindow(anchor.Hwnd) : SafeDpiForSystem();
                if (dpi < 48) dpi = 96;
                double scale = dpi / 96.0;
                Region large = BuildRegion(centerX, centerY, (int)Math.Round(640.0 * scale), (int)Math.Round(360.0 * scale), bounds, anchorSource);
                Region hint = BuildRegion(centerX, centerY, (int)Math.Round(240.0 * scale), (int)Math.Round(150.0 * scale), bounds, anchorSource);
                string anchorSignature = anchorSource + ":" + large.X + "," + large.Y + "," + large.Width + "," + large.Height + ":" + scale.ToString("0.00");
                if (lastAnchor != "" && anchorSignature != lastAnchor)
                {
                    AddEvent(events, t, "anchor", anchorSignature);
                }
                lastAnchor = anchorSignature;

                long captureStart = Now(watch);
                bool largeOk = large.Width > 0 && large.Height > 0 && largeFrame.Capture(screen, large.X, large.Y, large.Width, large.Height);
                long captureMs = Now(watch) - captureStart;
                captures.Add(captureMs);
                if (largeFrame.UsedGetPixel) bitbltFallbacks++;
                int hintOffsetX = hint.X - large.X;
                int hintOffsetY = hint.Y - large.Y;
                bool hintOk = largeOk && hint.Width > 0 && hint.Height > 0 && hintOffsetX >= 0 && hintOffsetY >= 0
                    && hintOffsetX + hint.Width <= large.Width && hintOffsetY + hint.Height <= large.Height;
                Stats largeStats = largeOk ? Stats.ComputeSubset(largeFrame.Pixels, largeFrame.Width, largeFrame.Height, 0, 0, large.Width, large.Height) : new Stats();
                Stats hintStats = hintOk ? Stats.ComputeSubset(largeFrame.Pixels, largeFrame.Width, largeFrame.Height, hintOffsetX, hintOffsetY, hint.Width, hint.Height) : new Stats();
                Ownership ownership = MeasureOwnership(large, hint, targetPid);
                string cls = largeOk ? Classify(largeStats, ownership.CenterOwned, ownership.TopClass) : "capture-error";
                string hintClass = hintOk ? Classify(hintStats, ownership.HintOwned, ownership.HintTopClass) : "capture-error";

                // Capture the composed desktop at the selected HWND's extended
                // bounds. The center ROIs remain for compatibility with older
                // reports; title/menu/content are evaluated from this one
                // additional 1:1 full-window capture.
                FrameGeometry geometry = anchor != null
                    ? BuildGeometry(ExtendedBounds(anchor), dpi, anchor == mainWindow, ScreenBounds())
                    : BuildGeometry(new RECT(), dpi, false, ScreenBounds());
                long fullCaptureStart = Now(watch);
                bool fullOk = anchor != null && geometry.Full.Width > 0 && geometry.Full.Height > 0
                    && fullFrame.Capture(screen, geometry.Capture.Left, geometry.Capture.Top, geometry.Full.Width, geometry.Full.Height);
                long fullCaptureMs = Now(watch) - fullCaptureStart;
                if (anchor != null && !fullOk) fullCaptureFailures++;
                if (anchor == mainWindow && mainWindow != null && geometry.Clipped) clippedMainSamples++;
                if (fullFrame.UsedGetPixel) bitbltFallbacks++;
                Stats fullStats = fullOk ? Stats.Compute(fullFrame.Pixels, fullFrame.Width, fullFrame.Height) : new Stats();
                Stats titleStats = fullOk && geometry.TopAvailable
                    ? Stats.ComputeSubset(fullFrame.Pixels, fullFrame.Width, fullFrame.Height, geometry.Title.X, geometry.Title.Y, geometry.Title.Width, geometry.Title.Height) : new Stats();
                Stats menuStats = fullOk && geometry.TopAvailable
                    ? Stats.ComputeSubset(fullFrame.Pixels, fullFrame.Width, fullFrame.Height, geometry.Menu.X, geometry.Menu.Y, geometry.Menu.Width, geometry.Menu.Height) : new Stats();
                Stats contentStats = fullOk
                    ? Stats.ComputeSubset(fullFrame.Pixels, fullFrame.Width, fullFrame.Height, geometry.Content.X, geometry.Content.Y, geometry.Content.Width, geometry.Content.Height) : new Stats();
                Ownership fullOwnership = fullOk ? MeasureOwnership(
                    RegionFromRect(geometry.Capture.Left, geometry.Capture.Top, geometry.Full.Width, geometry.Full.Height, "window-full"),
                    RegionFromRect(geometry.Capture.Left + geometry.Content.X, geometry.Capture.Top + geometry.Content.Y, geometry.Content.Width, geometry.Content.Height, "content"), targetPid) : new Ownership();
                int mainOwnedPoints = mainVisible && anchor == mainWindow && fullOk ? CountWindowPoints(geometry.Capture, mainWindow.Hwnd) : 0;
                bool overlayOwned = mainOwnedPoints > 0;
                string fullClass = fullOk ? Classify(fullStats, fullOwnership.CenterOwned, fullOwnership.TopClass) : "capture-error";
                string contentClass = fullOk ? Classify(contentStats, fullOwnership.HintOwned, fullOwnership.HintTopClass) : "capture-error";
                string contentVerdict = fullOk ? ContentVerdict(anchor == mainWindow, fullClass,
                    titleStats.Ink, titleStats.Edge, menuStats.Ink, menuStats.Edge,
                    contentStats.Ink, contentStats.Edge, contentStats.Grid, fullStats.Grid, geometry.TopAvailable) : "capture-error";
                bool topPaint = geometry.TopAvailable && (titleStats.Ink >= 0.004 || titleStats.Edge >= 0.004 || menuStats.Ink >= 0.003 || menuStats.Edge >= 0.003);
                string phase;
                if (mainReady) phase = "post-ready";
                else if (mainVisible) phase = "main";
                else if (startupVisible) phase = "startup";
                else if (continuityStart >= 0) phase = "gap";
                else phase = "prelaunch";
                string phaseClass = phase == "startup" ? hintClass : cls;
                if (phaseClass == "capture-error" && cls != "capture-error") phaseClass = cls;
                if (!largeOk) sampleFailures++;
                if (firstStats == null && largeOk) firstStats = largeStats;
                lastStats = largeOk ? largeStats : lastStats;

                if (firstClass == "") firstClass = cls;
                lastClass = cls;
                if (firstPhaseClass == "") firstPhaseClass = phaseClass;
                lastPhaseClass = phaseClass;

                Dictionary<string,object> sample = new Dictionary<string,object>();
                sample["i"] = sampleIndex;
                sample["t"] = t;
                sample["phase"] = phase;
                sample["class"] = cls;
                sample["phaseClass"] = phaseClass;
                sample["hintClass"] = hintClass;
                sample["paper"] = Math.Round(largeStats.Paper, 4);
                sample["dark"] = Math.Round(largeStats.Dark, 4);
                sample["white"] = Math.Round(largeStats.White, 4);
                sample["black"] = Math.Round(largeStats.Black, 4);
                sample["other"] = Math.Round(largeStats.Other, 4);
                sample["edge"] = Math.Round(largeStats.Edge, 5);
                sample["std"] = Math.Round(largeStats.StdLuma, 3);
                sample["hintPaper"] = Math.Round(hintStats.Paper, 4);
                sample["hintDark"] = Math.Round(hintStats.Dark, 4);
                sample["hintWhite"] = Math.Round(hintStats.White, 4);
                sample["owned"] = ownership.Owned;
                sample["centerOwned"] = ownership.CenterOwned;
                sample["hintOwned"] = ownership.HintOwned;
                sample["topClass"] = ownership.TopClass;
                sample["topPid"] = ownership.TopPid;
                sample["fgClass"] = foregroundClass;
                sample["fgPid"] = foregroundPid;
                sample["startup"] = startupVisible;
                sample["main"] = mainVisible;
                sample["webviewChildClass"] = webviewChildClass;
                sample["anchor"] = anchorSource;
                sample["large"] = new int[] { large.X, large.Y, large.Width, large.Height };
                sample["hint"] = new int[] { hint.X, hint.Y, hint.Width, hint.Height };
                sample["captureMs"] = captureMs;
                sample["fullCapture"] = fullOk;
                sample["fullCaptureMs"] = fullCaptureMs;
                sample["fullClass"] = fullClass;
                sample["contentClass"] = contentClass;
                sample["contentVerdict"] = contentVerdict;
                sample["mainOverlayOwned"] = overlayOwned;
                sample["mainOwnedPoints"] = mainOwnedPoints;
                sample["fullOwned"] = fullOwnership.Owned;
                sample["topPaint"] = topPaint;
                sample["geometry"] = GeometryJson(geometry);
                sample["fullStats"] = StatsJson(fullStats);
                sample["titleStats"] = StatsJson(titleStats);
                sample["menuStats"] = StatsJson(menuStats);
                sample["contentStats"] = StatsJson(contentStats);
                if (lastSample >= 0)
                {
                    long gap = t - lastSample;
                    gaps.Add(gap);
                    if (gap > maxGap) maxGap = gap;
                    sample["gapMs"] = gap;
                    if (gap > Math.Max(25, (long)Math.Round(1000.0 / refresh * 2.0)) && t - lastGapWarning > 500)
                    {
                        lastGapWarning = t;
                        Dictionary<string,object> warning = new Dictionary<string,object>();
                        warning["kind"] = "sample-gap";
                        warning["tMs"] = t;
                        warning["gapMs"] = gap;
                        warnings.Add(warning);
                    }
                }
                samples.Add(sample);
                lastSample = t;

                if (firstOwned < 0 && ownership.CenterOwned && (startupVisible || mainVisible))
                {
                    firstOwned = t;
                    AddEvent(events, t, "first-owned-pixel", cls + "/" + hintClass);
                }
                bool visiblePaint = phaseClass == "paper" || phaseClass == "dark" || phaseClass == "white" || phaseClass == "black";
                if (continuityStart < 0 && ownership.CenterOwned && (startupVisible || mainVisible) && visiblePaint)
                {
                    continuityStart = t;
                    firstApp = t;
                    firstAppStats = phase == "startup" ? hintStats : largeStats;
                    AddEvent(events, t, "first-app-pixel", phase + ":" + phaseClass);
                    if (captureEvidence && !firstAppSaved)
                    {
                        firstAppSaved = true;
                        QueuePixels(pendingEvidence, "first-app.png", largeFrame, null);
                    }
                }
                if (firstApp >= 0 && firstStable < 0 && (phaseClass == "paper" || phaseClass == "dark"))
                {
                    firstStable = t;
                    detectedTheme = phaseClass;
                    if (expected == "") expected = phaseClass;
                    AddEvent(events, t, "first-stable", phaseClass);
                    if (captureEvidence && !firstStableSaved)
                    {
                        firstStableSaved = true;
                        QueuePixels(pendingEvidence, "first-stable.png", largeFrame, null);
                    }
                }
                if (mainVisible)
                {
                    bool nativeMain = mainWindow != null && mainWindow.ClassName == "InkstoneNativeMainProbe";
                    if (nativeShellFirst >= 0 && captureEvidence && !nativeShellSaved)
                    {
                        nativeShellSaved = true;
                        QueuePixels(pendingEvidence, "native-shell.png", fullOk ? fullFrame : largeFrame, null);
                    }
                    if (webviewChildFirst >= 0 && captureEvidence && !webviewSaved)
                    {
                        webviewSaved = true;
                        QueuePixels(pendingEvidence, "webview-child.png", fullOk ? fullFrame : largeFrame, null);
                    }
                    if (captureEvidence && !mainFirstSaved && fullOk)
                    {
                        mainFirstSaved = true;
                        QueuePixels(pendingEvidence, "main-first.png", fullFrame, null);
                    }
                    if (overlayOwned && mainOverlayFirst < 0)
                    {
                        mainOverlayFirst = t;
                        AddEvent(events, t, "main-overlay", contentVerdict);
                    }
                    bool contentMain = overlayOwned && contentVerdict == "main-content";
                    if (contentMain && mainContentFirst < 0)
                    {
                        mainContentFirst = t;
                        AddEvent(events, t, "main-content", fullClass);
                        if (captureEvidence && !mainContentSaved)
                        {
                            mainContentSaved = true;
                            QueuePixels(pendingEvidence, "main-content.png", fullFrame, null);
                        }
                    }
                    if (contentVerdict == "bootstrap") bootstrapSamples++;
                    if (contentVerdict == "empty") emptyMainSamples++;
                    if (overlayOwned && geometry.TopAvailable && !topPaint) topPaintFailures++;
                    if (contentMain && !mainReady && t - mainContentFirst >= Math.Max(2, interval * 2))
                    {
                        mainReady = true;
                        mainReadyMs = t;
                        mainReadyBasis = "full-window-content";
                        AddEvent(events, t, "main-ready", mainReadyBasis);
                    }
                    if (!mainReady && mainFirst >= 0 && t - mainFirst >= (nativeMain ? 2000 : 1200))
                    {
                        mainReady = true;
                        mainReadyMs = t;
                        mainReadyBasis = "visible-fallback";
                        AddEvent(events, t, "main-ready", mainReadyBasis);
                        Dictionary<string,object> warning = new Dictionary<string,object>();
                        warning["kind"] = "content-fallback";
                        warning["tMs"] = t;
                        warnings.Add(warning);
                    }
                }
                if (mainReady && captureEvidence && !mainReadySaved && fullOk)
                {
                    mainReadySaved = true;
                    QueuePixels(pendingEvidence, "main-ready.png", fullFrame, null);
                }

                if (overlayOwned)
                {
                    string fullBad = BadKind(fullClass, expected, fullStats);
                    if (contentVerdict == "empty" || contentVerdict == "bootstrap") fullBad = "main-" + contentVerdict;
                    if (contentVerdict == "main-content" && geometry.TopAvailable && !topPaint) fullBad = "top-unpainted";
                    if (fullBad != "" && lastBadKind != fullBad)
                    {
                        Dictionary<string,object> violation = AddViolation(violations.Count, pendingEvidence, captureEvidence, t, fullBad,
                            phase, fullClass, contentVerdict, hintClass, fullOwnership, foregroundClass, foregroundPid,
                            fullFrame, geometry.Content.X, geometry.Content.Y, geometry.Full, geometry.Content, geometry.Window);
                        violation["geometry"] = GeometryJson(geometry);
                        violation["titleStats"] = StatsJson(titleStats);
                        violation["menuStats"] = StatsJson(menuStats);
                        violation["contentStats"] = StatsJson(contentStats);
                        violations.Add(violation);
                        lastBadKind = fullBad;
                        badStart = t;
                    }
                    else if (fullBad == "" && lastBadKind != "")
                    {
                        AddEvent(events, t, "recovered", lastBadKind + ":" + (t - badStart) + "ms");
                        lastBadKind = "";
                        badStart = -1;
                    }
                }
                if (firstApp >= 0 && !overlayOwned)
                {
                    Stats phaseStats = phase == "startup" ? hintStats : largeStats;
                    string kind = BadKind(phaseClass, expected, phaseStats);
                    if (kind != "")
                    {
                        if (lastBadKind != kind)
                        {
                            violations.Add(AddViolation(violations.Count, pendingEvidence, captureEvidence, t, kind,
                                phase, cls, phaseClass, hintClass, ownership, foregroundClass, foregroundPid,
                                largeFrame, hintOffsetX, hintOffsetY, large, hint, anchor != null ? ExtendedBounds(anchor) : new RECT()));
                            lastBadKind = kind;
                            badStart = t;
                        }
                    }
                    else if (lastBadKind != "")
                    {
                        AddEvent(events, t, "recovered", lastBadKind + ":" + (t - badStart) + "ms");
                        lastBadKind = "";
                        badStart = -1;
                    }
                    if (phaseClass == "desktop") desktopSamples++;
                    if (phaseClass == "white") whiteSamples++;
                    if (phaseClass == "black") blackSamples++;
                    if (cls == "desktop") rawDesktopSamples++;
                    if (cls == "white") rawWhiteSamples++;
                    if (cls == "black") rawBlackSamples++;
                    if (!mainReady)
                    {
                        if (!ownership.CenterOwned)
                        {
                            if (uncoveredStart < 0)
                            {
                                uncoveredStart = t;
                                AddEvent(events, t, "coverage-lost", cls);
                            }
                        }
                        else if (uncoveredStart >= 0)
                        {
                            long uncovered = t - uncoveredStart;
                            if (uncovered > maxUncoveredGap) maxUncoveredGap = uncovered;
                            uncoveredGaps++;
                            AddEvent(events, t, "coverage-restored", uncovered + "ms");
                            uncoveredStart = -1;
                        }
                    }
                }

                if (startupLast >= 0 && !startupVisible && !mainVisible)
                {
                    if (handoffStart < 0)
                    {
                        handoffStart = t;
                        AddEvent(events, t, "handoff-started", phaseClass);
                    }
                }
                if (mainVisible && handoffStart >= 0)
                {
                    long handoff = t - handoffStart;
                    metrics["handoffGapMs"] = handoff;
                    AddEvent(events, t, "handoff-ended", handoff + "ms");
                    if (handoff > 0)
                    {
                        Dictionary<string,object> warning = new Dictionary<string,object>();
                        warning["kind"] = "handoff-gap";
                        warning["tMs"] = t;
                        warning["gapMs"] = handoff;
                        warnings.Add(warning);
                    }
                    handoffStart = -1;
                }

                if (mainReady && t >= mainReadyMs + postReadyMs) break;

                sampleIndex++;
                long end = Now(watch);
                nextTick += interval;
                if (nextTick <= end) nextTick = end + 1;
                else SleepUntil(watch, nextTick);
            }

            if (uncoveredStart >= 0)
            {
                long uncovered = lastSample - uncoveredStart;
                if (uncovered > maxUncoveredGap) maxUncoveredGap = uncovered;
                uncoveredGaps++;
            }
            if (lastBadKind != "")
            {
                AddEvent(events, lastSample, "recovered", lastBadKind + ":" + (lastSample - badStart) + "ms");
                lastBadKind = "";
            }
            if (timedOut)
            {
                AddEvent(events, Now(watch), "timeout", "timeoutMs=" + timeoutMs);
                if (captureEvidence && largeFrame.Pixels != null)
                {
                    QueuePixels(pendingEvidence, "timeout-frame.png", largeFrame, null);
                }
            }

            if (startupFirst < 0 && mainFirst >= 0)
            {
                Dictionary<string,object> warning = new Dictionary<string,object>();
                warning["kind"] = "startup-frame-missing";
                warning["tMs"] = mainFirst;
                warnings.Add(warning);
            }
            if (mainFirst >= 0 && lastSample >= 0 && lastSample - mainFirst < 1500)
            {
                Dictionary<string,object> warning = new Dictionary<string,object>();
                warning["kind"] = "short-main-observation";
                warning["tMs"] = lastSample;
                warning["observedMs"] = lastSample - mainFirst;
                warning["targetMs"] = 1500;
                warnings.Add(warning);
            }
            if (mainClass == "InkstoneNativeMainProbe" && webviewChildFirst < 0 && mainReady)
            {
                Dictionary<string,object> warning = new Dictionary<string,object>();
                warning["kind"] = "no-webview-child-marker";
                warning["tMs"] = mainReadyMs;
                warnings.Add(warning);
            }
            if (mainFirst < 0)
            {
                status = startupFirst < 0 ? "no-app-window" : "timeout";
            }
            else if (!mainReady)
            {
                status = timedOut ? "timeout" : (processExited ? "process-exited" : "timeout");
            }
            else if (violations.Count > 0)
            {
                status = "flicker";
            }
            else if (mainContentFirst < 0 || mainOverlayFirst < 0 || fullCaptureFailures > 0 || clippedMainSamples > 0)
            {
                status = "inconclusive";
            }
        }
        catch (Exception exception)
        {
            error = exception.ToString();
            status = "probe-error";
            AddEvent(events, Now(watch), "error", exception.Message);
        }
        finally
        {
            evidencePendingCount = pendingEvidence.Count;
            if (pendingEvidence.Count > 0)
            {
                long flushStart = Now(watch);
                FlushEvidence(pendingEvidence, evidenceDir, evidence);
                evidenceFlushMs = Now(watch) - flushStart;
            }

            if (process != null && !noClose && !process.HasExited)
            {
                if (processVerified)
                {
                    try
                    {
                        List<WinInfo> current = EnumerateTargetWindows(targetPid);
                        IntPtr closeWindow = IntPtr.Zero;
                        for (int index = 0; index < current.Count; index++)
                        {
                            WinInfo info = current[index];
                            if (info.Visible && !info.Cloaked && (info.ClassName == "Tauri Window" || info.ClassName == "InkstoneNativeMainProbe")) { closeWindow = info.Hwnd; break; }
                        }
                        if (closeWindow == IntPtr.Zero)
                        {
                            for (int index = 0; index < current.Count; index++)
                            {
                                WinInfo info = current[index];
                                if (info.Visible && !info.Cloaked) { closeWindow = info.Hwnd; break; }
                            }
                        }
                        if (closeWindow != IntPtr.Zero) PostMessage(closeWindow, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                        if (process.WaitForExit(closeTimeoutMs)) cleanup = "closed-verified";
                        else
                        {
                            try
                            {
                                process.Kill();
                                process.WaitForExit(2000);
                                cleanup = "killed-verified";
                            }
                            catch { cleanup = "kill-failed"; }
                        }
                    }
                    catch (Exception closeError)
                    {
                        cleanup = "close-error";
                        AddEvent(events, Now(watch), "close-error", closeError.Message);
                    }
                }
                else cleanup = "skipped-unverified";
            }
            else if (process != null && noClose) cleanup = "left-running";
            else if (process != null && process.HasExited) cleanup = "already-exited";

            try { largeFrame.Dispose(); } catch { }
            try { fullFrame.Dispose(); } catch { }
            try { timeEndPeriod(1); } catch { }
            if (screen != IntPtr.Zero) { try { ReleaseDC(IntPtr.Zero, screen); } catch { } }
            if (previousDpi != IntPtr.Zero) { try { SetThreadDpiAwarenessContext(previousDpi); } catch { } }

            long duration = Now(watch);
            int exitCode = process != null ? SafeExit(process) : -1;
            int intervalMedian = 0;
            int intervalP95 = 0;
            long intervalMax = 0;
            int captureMedian = 0;
            int captureMax = 0;
            for (int index = 0; index < gaps.Count; index++)
            {
                long value = (long)Math.Round(gaps[index]);
                if (value > intervalMax) intervalMax = value;
            }
            if (gaps.Count > 0)
            {
                gaps.Sort();
                intervalMedian = (int)Math.Round(gaps[gaps.Count / 2]);
                intervalP95 = (int)Math.Round(gaps[Math.Min(gaps.Count - 1, (int)Math.Ceiling(gaps.Count * 0.95) - 1)]);
            }
            if (captures.Count > 0)
            {
                captures.Sort();
                captureMedian = (int)Math.Round(captures[captures.Count / 2]);
                captureMax = (int)Math.Round(captures[captures.Count - 1]);
            }
            metrics["samples"] = samples.Count;
            metrics["sampleSpanMs"] = lastSample >= 0 ? lastSample : 0;
            metrics["sampleIntervalMedianMs"] = intervalMedian;
            metrics["sampleIntervalP95Ms"] = intervalP95;
            metrics["sampleIntervalMaxMs"] = intervalMax;
            metrics["sampleGapsOverRefresh"] = CountOver(gaps, 1000.0 / (metrics.ContainsKey("refreshHz") ? Convert.ToInt32(metrics["refreshHz"]) : 60));
            metrics["captureMedianMs"] = captureMedian;
            metrics["captureMaxMs"] = captureMax;
            metrics["captureFailures"] = sampleFailures;
            metrics["bitbltFallbackSamples"] = bitbltFallbacks;
            metrics["bitbltMode"] = "SRCCOPY";
            metrics["oneCapturePerSample"] = false;
            metrics["fullWindowCaptureFailures"] = fullCaptureFailures;
            metrics["clippedMainSamples"] = clippedMainSamples;
            metrics["mainOverlayFirstMs"] = mainOverlayFirst;
            metrics["bootstrapSamples"] = bootstrapSamples;
            metrics["emptyMainSamples"] = emptyMainSamples;
            metrics["topPaintFailures"] = topPaintFailures;
            metrics["evidencePendingCount"] = evidencePendingCount;
            metrics["evidenceFlushMs"] = evidenceFlushMs;
            metrics["evidenceWritten"] = evidence.Count;
            metrics["firstOwnedMs"] = firstOwned;
            metrics["firstAppPixelMs"] = firstApp;
            metrics["firstStableMs"] = firstStable;
            metrics["startupFrameFirstMs"] = startupFirst;
            metrics["startupFrameLastMs"] = startupLast;
            metrics["mainWindowFirstMs"] = mainFirst;
            metrics["mainWindowClass"] = mainClass;
            metrics["nativeShellFirstMs"] = nativeShellFirst;
            metrics["webviewChildFirstMs"] = webviewChildFirst;
            metrics["webviewChildClass"] = webviewChildClassFirst;
            metrics["mainContentFirstMs"] = mainContentFirst;
            metrics["mainReadyMs"] = mainReadyMs;
            metrics["mainReady"] = mainReady;
            metrics["mainReadyBasis"] = mainReadyBasis;
            metrics["continuityStartMs"] = continuityStart;
            metrics["continuityEndMs"] = lastSample;
            metrics["expectedTheme"] = expected;
            metrics["detectedTheme"] = detectedTheme;
            metrics["themeSource"] = expectedTheme == "" ? "detected" : "cli";
            metrics["desktopSamples"] = rawDesktopSamples;
            metrics["whiteSamples"] = rawWhiteSamples;
            metrics["blackSamples"] = rawBlackSamples;
            metrics["phaseDesktopSamples"] = desktopSamples;
            metrics["phaseWhiteSamples"] = whiteSamples;
            metrics["phaseBlackSamples"] = blackSamples;
            metrics["rawDesktopSamples"] = rawDesktopSamples;
            metrics["rawWhiteSamples"] = rawWhiteSamples;
            metrics["rawBlackSamples"] = rawBlackSamples;
            metrics["maxSampleGapMs"] = maxGap;
            metrics["maxUncoveredGapMs"] = maxUncoveredGap;
            metrics["uncoveredGapCount"] = uncoveredGaps;
            metrics["handoffGapMs"] = metrics.ContainsKey("handoffGapMs") ? metrics["handoffGapMs"] : 0;
            metrics["windowChangeCount"] = windowChanges.Count;
            metrics["foregroundChangeCount"] = foregroundChanges;
            metrics["startupSamples"] = startupCount;
            metrics["mainSamples"] = mainCount;
            metrics["firstFrameClass"] = firstClass;
            metrics["lastFrameClass"] = lastClass;
            metrics["firstPhaseClass"] = firstPhaseClass;
            metrics["lastPhaseClass"] = lastPhaseClass;
            metrics["postReadyTargetMs"] = postReadyMs;
            metrics["observedAfterMainMs"] = mainFirst >= 0 && lastSample >= 0 ? lastSample - mainFirst : 0;
            metrics["observedAfterReadyMs"] = mainReadyMs >= 0 && lastSample >= 0 ? lastSample - mainReadyMs : 0;
            metrics["exitCode"] = exitCode;
            metrics["processExitedEarly"] = processExited && !mainReady;
            metrics["durationMs"] = duration;
            if (firstStats != null) metrics["firstFrame"] = StatsJson(firstStats);
            if (firstAppStats != null) metrics["firstAppFrame"] = StatsJson(firstAppStats);
            if (lastStats != null) metrics["lastFrame"] = StatsJson(lastStats);

            result["schema"] = "inkstone-startup-continuity/1";
            result["probe"] = "startup-continuity/1";
            result["startedAt"] = startedAt.ToString("o");
            result["finishedAt"] = DateTimeOffset.UtcNow.ToString("o");
            result["durationMs"] = duration;
            result["status"] = status;
            result["error"] = error;
            result["executable"] = exe;
            result["pid"] = targetPid;
            result["processPath"] = processPath;
            result["processPathVerified"] = processVerified;
            result["exitCode"] = exitCode;
            result["cleanup"] = cleanup;
            result["metrics"] = metrics;
            result["violations"] = violations;
            result["warnings"] = warnings;
            result["windowChanges"] = windowChanges;
            result["events"] = events;
            result["evidence"] = evidence;
            result["samples"] = samples;
            result["limitations"] = new string[]
            {
                "Baseline is Process.Start of the requested EXE, not a physical mouse click.",
                "The center and full-window captures are sequential and can straddle compositor frames; full-window pixels include occluders.",
                "Full-window title/menu/content regions are DPI-scaled estimates, and pixel heuristics cannot prove document identity or scroll position. Review geometry and evidence.",
                "The main overlay arms on the first sampled point resolving to the main HWND, even if the startup frame remains visible; five points cannot exclude partial occlusion.",
                "A clipped window or a capture failure makes full-window coverage incomplete; inspect geometry and status.",
                "Samples use BitBlt SRCCOPY from the composed desktop; GetPixel is the fallback when BitBlt fails.",
                "The target PID must own the top-level window under the ROI; desktop or another application is recorded as an interruption.",
                "During the startup phase the central hint ROI is authoritative because a newly created HWND can exist for one compositor frame before its pixels are readable.",
                "A native startup frame is expected to use class InkstoneStartupFrame and the main window class Tauri Window or InkstoneNativeMainProbe.",
                "Main content and readiness are pixel heuristics; visible-fallback is inconclusive if no content was detected.",
                "Window visibility, the foreground window and UI Automation are not used as first-feedback evidence.",
                "Evidence PNGs are queued from the exact sampled frame and written after sampling; -window-after screenshots are captured after sampling and are diagnostic only.",
                "Very short flashes between two samples cannot be observed; inspect the reported sample interval and gaps."
            };
        }
        return result;
    }

    private static Dictionary<string,object> AddViolation(
        int index, List<PendingEvidence> pendingEvidence, bool captureEvidence, long t, string kind, string phase,
        string rawClass, string phaseClass, string hintClass,
        Ownership ownership, string foregroundClass, int foregroundPid,
        CapturedFrame frame, int hintOffsetX, int hintOffsetY, Region largeRegion, Region hintRegion, RECT windowBounds)
    {
        Dictionary<string,object> violation = new Dictionary<string,object>();
        violation["index"] = index;
        violation["kind"] = kind;
        violation["tMs"] = t;
        violation["phase"] = phase;
        violation["rawClass"] = rawClass;
        violation["phaseClass"] = phaseClass;
        violation["hintClass"] = hintClass;
        violation["topClass"] = ownership.TopClass;
        violation["topPid"] = ownership.TopPid;
        violation["fgClass"] = foregroundClass;
        violation["fgPid"] = foregroundPid;
        List<string> files = new List<string>();
        if (captureEvidence && index < 30)
        {
            string baseName = String.Format("v{0:D3}-{1}-{2}ms", index, kind, t);
            QueuePixels(pendingEvidence, baseName + "-large.png", frame, files);
            QueuePixelsSubset(pendingEvidence, baseName + "-hint.png", frame, hintOffsetX, hintOffsetY, hintRegion.Width, hintRegion.Height, files);
            if (index < 2 && windowBounds.Right > windowBounds.Left && windowBounds.Bottom > windowBounds.Top)
            {
                QueueWindow(pendingEvidence, baseName + "-window-after.png", windowBounds, files);
            }
        }
        violation["evidence"] = files;
        return violation;
    }

    private static string BadKind(string cls, string expected, Stats stats)
    {
        if (cls == "desktop") return "desktop-interruption";
        if (cls == "white") return "white-flash";
        if (cls == "black") return "black-flash";
        if (cls == "other")
        {
            if (stats != null && stats.Paper + stats.Dark + stats.White + stats.Black >= 0.20) return "";
            return "unexpected-background";
        }
        if (expected == "paper" && cls == "dark") return "theme-flash";
        if (expected == "dark" && cls == "paper") return "theme-flash";
        return "";
    }

    private static string Classify(Stats stats, bool owned, string topClass)
    {
        return ClassifyFractions(stats.Paper, stats.Dark, stats.White, stats.Black, owned, topClass);
    }

    private static string ClassifyFractions(double paper, double dark, double white, double black, bool owned, string topClass)
    {
        if (!owned)
        {
            if (String.IsNullOrEmpty(topClass) || topClass == "Progman" || topClass == "WorkerW" || topClass == "SysListView32") return "desktop";
            return "occluded";
        }
        if (paper >= 0.30 && paper >= dark && paper >= white) return "paper";
        if (dark >= 0.30 && dark >= paper && dark >= white) return "dark";
        if (white >= 0.30) return "white";
        if (black >= 0.30) return "black";
        return "other";
    }

    private static bool IsThemeClass(string cls)
    {
        return cls == "paper" || cls == "dark";
    }

    // A theme-colored window is not necessarily the real application content.
    // The bootstrap/loading surface is theme-colored but only paints a small
    // centered message; the real App paints native title/menu text plus a
    // sidebar, toolbar and body text across the content region. Ink is the
    // fraction of pixels differing from the region mean luma; Grid is the
    // fraction of content cells that contain any ink.
    private static string ContentVerdict(
        bool mainWindow, string cls,
        double titleInk, double titleEdge, double menuInk, double menuEdge,
        double contentInk, double contentEdge, double contentGrid, double fullGrid,
        bool topAvailable)
    {
        if (!mainWindow) return "splash";
        if (!IsThemeClass(cls)) return "n/a";
        bool topPaint = topAvailable
            && (titleInk >= 0.004 || titleEdge >= 0.004 || menuInk >= 0.003 || menuEdge >= 0.003);
        bool bodyPaint = contentInk >= 0.004 && contentEdge >= 0.0012 && contentGrid >= 0.14;
        if (bodyPaint && (topPaint || fullGrid >= 0.25)) return "main-content";
        if (topPaint) return "bootstrap";
        if (contentInk >= 0.001 || contentEdge >= 0.0008) return "bootstrap";
        return "empty";
    }

    private sealed class Ownership
    {
        public int Owned;
        public bool CenterOwned;
        public bool HintOwned;
        public string TopClass = "";
        public int TopPid;
        public string HintTopClass = "";
    }

    private static Ownership MeasureOwnership(Region large, Region hint, int targetPid)
    {
        Ownership ownership = new Ownership();
        int[] xs = new int[] {
            large.X + large.Width / 2,
            large.X + large.Width / 4,
            large.X + large.Width * 3 / 4,
            large.X + large.Width / 4,
            large.X + large.Width * 3 / 4
        };
        int[] ys = new int[] {
            large.Y + large.Height / 2,
            large.Y + large.Height / 4,
            large.Y + large.Height / 4,
            large.Y + large.Height * 3 / 4,
            large.Y + large.Height * 3 / 4
        };
        for (int index = 0; index < xs.Length; index++)
        {
            IntPtr root;
            int pid;
            string cls;
            TopAt(xs[index], ys[index], out root, out pid, out cls);
            if (index == 0)
            {
                ownership.TopClass = cls;
                ownership.TopPid = pid;
                ownership.CenterOwned = pid == targetPid && IsAppClass(cls);
            }
            if (pid == targetPid && IsAppClass(cls)) ownership.Owned++;
        }
        IntPtr hintRoot;
        int hintPid;
        string hintClass;
        TopAt(hint.X + hint.Width / 2, hint.Y + hint.Height / 2, out hintRoot, out hintPid, out hintClass);
        ownership.HintTopClass = hintClass;
        ownership.HintOwned = hintPid == targetPid && IsAppClass(hintClass);
        return ownership;
    }

    private static int CountWindowPoints(RECT rect, IntPtr expected)
    {
        int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top, count = 0;
        int[] xs = { 50, 20, 80, 20, 80 };
        int[] ys = { 50, 20, 20, 80, 80 };
        for (int i = 0; i < xs.Length; i++)
        {
            IntPtr root; int pid; string cls;
            TopAt(rect.Left + width * xs[i] / 100, rect.Top + height * ys[i] / 100, out root, out pid, out cls);
            if (root == expected) count++;
        }
        return count;
    }

    private static void TopAt(int x, int y, out IntPtr root, out int pid, out string cls)
    {
        IntPtr window = WindowFromPoint(new POINT(x, y));
        if (window == IntPtr.Zero)
        {
            root = IntPtr.Zero;
            pid = 0;
            cls = "";
            return;
        }
        root = GetAncestor(window, GA_ROOT);
        if (root == IntPtr.Zero) root = window;
        GetWindowThreadProcessId(root, out pid);
        StringBuilder name = new StringBuilder(256);
        GetClassName(root, name, name.Capacity);
        cls = name.ToString();
    }

    private static bool IsAppClass(string cls)
    {
        return cls == "Tauri Window" || cls == "InkstoneStartupFrame" || cls == "InkstoneNativeMainProbe";
    }

    private static void Foreground(out string cls, out int pid)
    {
        IntPtr window = GetForegroundWindow();
        if (window == IntPtr.Zero)
        {
            cls = "";
            pid = 0;
            return;
        }
        GetWindowThreadProcessId(window, out pid);
        StringBuilder name = new StringBuilder(256);
        GetClassName(window, name, name.Capacity);
        cls = name.ToString();
    }

    private static List<WinInfo> EnumerateTargetWindows(int targetPid)
    {
        List<WinInfo> list = new List<WinInfo>();
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            int pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid != targetPid) return true;
            WinInfo info = new WinInfo();
            info.Hwnd = window;
            info.Pid = pid;
            StringBuilder name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            info.ClassName = name.ToString();
            info.Visible = IsWindowVisible(window);
            GetWindowRect(window, out info.Rect);
            if (info.Visible)
            {
                StringBuilder title = new StringBuilder(512);
                GetWindowText(window, title, title.Capacity);
                info.Title = title.ToString();
                int cloaked = 0;
                if (DwmGetWindowAttribute(window, DWMWA_CLOAKED, out cloaked, 4) == 0) info.Cloaked = cloaked != 0;
                RECT extended;
                if (DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, out extended, 16) == 0 && extended.Right > extended.Left && extended.Bottom > extended.Top)
                {
                    info.Extended = extended;
                }
                else info.Extended = info.Rect;
            }
            else
            {
                info.Extended = info.Rect;
            }
            list.Add(info);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    private static string FindWebViewChild(IntPtr parent)
    {
        string found = "";
        EnumChildWindows(parent, delegate(IntPtr child, IntPtr data)
        {
            StringBuilder name = new StringBuilder(256);
            GetClassName(child, name, name.Capacity);
            string cls = name.ToString();
            if (cls.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("WebView", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("Edge", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                found = cls;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    private static string WindowSignature(List<WinInfo> windows)
    {
        List<WinInfo> visible = new List<WinInfo>();
        for (int index = 0; index < windows.Count; index++)
        {
            WinInfo info = windows[index];
            if (info.Visible && !info.Cloaked) visible.Add(info);
        }
        visible.Sort(delegate(WinInfo left, WinInfo right) { return left.Hwnd.ToInt64().CompareTo(right.Hwnd.ToInt64()); });
        StringBuilder signature = new StringBuilder();
        for (int index = 0; index < visible.Count; index++)
        {
            WinInfo info = visible[index];
            RECT rect = ExtendedBounds(info);
            signature.Append(info.Hwnd.ToInt64()).Append(':').Append(info.ClassName).Append(':').Append(info.Title).Append(':')
                .Append(rect.Left).Append(',').Append(rect.Top).Append(',').Append(rect.Right).Append(',').Append(rect.Bottom).Append(';');
        }
        return signature.ToString();
    }

    private static void AddWindowChange(List<Dictionary<string,object>> list, long t, string signature, List<WinInfo> windows, string foregroundClass, int foregroundPid)
    {
        Dictionary<string,object> change = new Dictionary<string,object>();
        change["tMs"] = t;
        change["signature"] = signature;
        change["foregroundClass"] = foregroundClass;
        change["foregroundPid"] = foregroundPid;
        List<Dictionary<string,object>> entries = new List<Dictionary<string,object>>();
        for (int index = 0; index < windows.Count; index++)
        {
            WinInfo info = windows[index];
            Dictionary<string,object> entry = new Dictionary<string,object>();
            entry["hwnd"] = info.Hwnd.ToInt64();
            entry["pid"] = info.Pid;
            entry["class"] = info.ClassName;
            entry["title"] = info.Title;
            entry["visible"] = info.Visible;
            entry["cloaked"] = info.Cloaked;
            RECT rect = ExtendedBounds(info);
            entry["rect"] = new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
            entries.Add(entry);
        }
        change["windows"] = entries;
        list.Add(change);
    }

    private static void AddEvent(List<Dictionary<string,object>> events, long t, string kind, string detail)
    {
        Dictionary<string,object> value = new Dictionary<string,object>();
        value["tMs"] = t;
        value["kind"] = kind;
        if (!String.IsNullOrEmpty(detail)) value["detail"] = detail;
        events.Add(value);
    }

    private static RECT ExtendedBounds(WinInfo info)
    {
        RECT rect = info.Extended;
        if (rect.Right <= rect.Left || rect.Bottom <= rect.Top) rect = info.Rect;
        return rect;
    }

    private static RECT WorkArea(IntPtr window)
    {
        IntPtr monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
        MONITORINFO info = new MONITORINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        if (GetMonitorInfoW(monitor, ref info)) return info.rcWork;
        RECT fallback = new RECT();
        SystemParametersInfo(SPI_GETWORKAREA, 0, ref fallback, 0);
        if (fallback.Right > fallback.Left && fallback.Bottom > fallback.Top) return fallback;
        fallback.Left = 0;
        fallback.Top = 0;
        fallback.Right = GetSystemMetrics(0);
        fallback.Bottom = GetSystemMetrics(1);
        return fallback;
    }

    private static RECT ScreenBounds()
    {
        int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (width <= 0 || height <= 0)
        {
            left = 0;
            top = 0;
            width = GetSystemMetrics(0);
            height = GetSystemMetrics(1);
        }
        RECT screen = new RECT();
        screen.Left = left;
        screen.Top = top;
        screen.Right = left + width;
        screen.Bottom = top + height;
        return screen;
    }

    private static RECT Intersect(RECT left, RECT right)
    {
        RECT result = new RECT();
        result.Left = Math.Max(left.Left, right.Left);
        result.Top = Math.Max(left.Top, right.Top);
        result.Right = Math.Min(left.Right, right.Right);
        result.Bottom = Math.Min(left.Bottom, right.Bottom);
        return result;
    }

    private static Region RegionFromRect(int x, int y, int width, int height, string anchor)
    {
        Region region = new Region();
        region.X = x;
        region.Y = y;
        region.Width = Math.Max(0, width);
        region.Height = Math.Max(0, height);
        region.Anchor = anchor;
        return region;
    }

    private static FrameGeometry BuildGeometry(RECT window, int dpi, bool main, RECT screen)
    {
        FrameGeometry geometry = new FrameGeometry();
        geometry.Window = window;
        geometry.Main = main;
        RECT capture = Intersect(window, screen);
        if (capture.Right <= capture.Left || capture.Bottom <= capture.Top) capture = window;
        geometry.Capture = capture;
        geometry.Clipped = capture.Left != window.Left || capture.Top != window.Top
            || capture.Right != window.Right || capture.Bottom != window.Bottom;
        if (dpi < 48) dpi = 96;
        geometry.ScalePercent = (int)Math.Round(dpi * 100.0 / 96.0);
        int width = capture.Right - capture.Left;
        int height = capture.Bottom - capture.Top;
        geometry.Full = RegionFromRect(0, 0, width, height, "window-full");
        if (width <= 0 || height <= 0)
        {
            geometry.Title = RegionFromRect(0, 0, 0, 0, "title-empty");
            geometry.Menu = RegionFromRect(0, 0, 0, 0, "menu-empty");
            geometry.Content = RegionFromRect(0, 0, 0, 0, "content-empty");
            return geometry;
        }
        if (!main)
        {
            geometry.TopAvailable = false;
            geometry.Title = RegionFromRect(0, 0, 0, 0, "title-splash");
            geometry.Menu = RegionFromRect(0, 0, 0, 0, "menu-splash");
            geometry.Content = RegionFromRect(0, 0, width, height, "splash-content");
            return geometry;
        }
        double scale = dpi / 96.0;
        int titleHeight = Math.Max(0, (int)Math.Round(TITLE_HEIGHT_96 * scale));
        int menuHeight = Math.Max(0, (int)Math.Round(MENU_HEIGHT_96 * scale));
        int topLimit = Math.Max(1, height / 4);
        titleHeight = Math.Min(titleHeight, topLimit);
        menuHeight = Math.Min(menuHeight, topLimit);
        if (titleHeight + menuHeight + 24 > height)
        {
            titleHeight = 0;
            menuHeight = 0;
        }
        geometry.TopAvailable = titleHeight + menuHeight > 0;
        geometry.Title = RegionFromRect(0, 0, width, titleHeight, "title");
        geometry.Menu = RegionFromRect(0, titleHeight, width, menuHeight, "menu");
        // Keep both sidebars, the filename and formatting tools out of the
        // document sample. They can all be painted while the text is blank.
        int contentLeft = width / 5;
        int contentTop = Math.Max(height / 7, titleHeight + menuHeight);
        geometry.Content = RegionFromRect(contentLeft, contentTop, width * 3 / 5,
            Math.Max(0, height * 4 / 5 - contentTop), "document-body");
        return geometry;
    }

    private static Region BuildRegion(int centerX, int centerY, int desiredWidth, int desiredHeight, RECT bounds, string anchor)
    {
        Region region = new Region();
        region.Anchor = anchor;
        int boundsWidth = bounds.Right - bounds.Left;
        int boundsHeight = bounds.Bottom - bounds.Top;
        if (boundsWidth <= 0 || boundsHeight <= 0) return region;
        region.Width = Math.Min(desiredWidth, boundsWidth);
        region.Height = Math.Min(desiredHeight, boundsHeight);
        int x = centerX - region.Width / 2;
        int y = centerY - region.Height / 2;
        region.X = Math.Max(bounds.Left, Math.Min(bounds.Right - region.Width, x));
        region.Y = Math.Max(bounds.Top, Math.Min(bounds.Bottom - region.Height, y));
        region.Clamped = x != region.X || y != region.Y || desiredWidth != region.Width || desiredHeight != region.Height;
        return region;
    }

    private static bool Contains(RECT rect, int x, int y)
    {
        return x >= rect.Left && x < rect.Right && y >= rect.Top && y < rect.Bottom;
    }

    private static int SafeDpiForWindow(IntPtr window)
    {
        try
        {
            uint dpi = GetDpiForWindow(window);
            if (dpi > 0) return (int)dpi;
        }
        catch { }
        return SafeDpiForSystem();
    }

    private static int SafeDpiForSystem()
    {
        try
        {
            uint dpi = GetDpiForSystem();
            if (dpi > 0) return (int)dpi;
        }
        catch { }
        return 96;
    }

    private static long Now(Stopwatch watch)
    {
        return (long)Math.Round(watch.Elapsed.TotalMilliseconds);
    }

    private static void SleepUntil(Stopwatch watch, long targetMs)
    {
        while (true)
        {
            long remaining = targetMs - Now(watch);
            if (remaining <= 0) return;
            if (remaining > 2) Thread.Sleep((int)(remaining - 1));
            else Thread.SpinWait(50);
        }
    }

    private static int SafeExit(Process process)
    {
        try { if (process != null && process.HasExited) return process.ExitCode; } catch { }
        return -1;
    }

    private static bool SamePath(string left, string right)
    {
        try
        {
            if (String.IsNullOrEmpty(left) || String.IsNullOrEmpty(right)) return false;
            return String.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    private static string JoinArguments(string[] arguments)
    {
        if (arguments == null || arguments.Length == 0) return "";
        StringBuilder joined = new StringBuilder();
        for (int index = 0; index < arguments.Length; index++)
        {
            if (index > 0) joined.Append(' ');
            joined.Append(Quote(arguments[index]));
        }
        return joined.ToString();
    }

    private static string Quote(string value)
    {
        if (value == null) return "\"\"";
        if (value.Length == 0) return "\"\"";
        if (value.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return value;
        StringBuilder quoted = new StringBuilder();
        quoted.Append('"');
        int backslashes = 0;
        for (int index = 0; index < value.Length; index++)
        {
            char character = value[index];
            if (character == '\\')
            {
                backslashes++;
            }
            else if (character == '"')
            {
                quoted.Append('\\', backslashes * 2 + 1);
                quoted.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0) quoted.Append('\\', backslashes);
                quoted.Append(character);
                backslashes = 0;
            }
        }
        if (backslashes > 0) quoted.Append('\\', backslashes * 2);
        quoted.Append('"');
        return quoted.ToString();
    }

    private static void QueuePixels(List<PendingEvidence> pending, string name, CapturedFrame frame, List<string> owner)
    {
        if (frame == null || frame.Pixels == null || frame.Width <= 0 || frame.Height <= 0) return;
        PendingEvidence item = new PendingEvidence();
        item.Name = name;
        item.Pixels = (byte[])frame.Pixels.Clone();
        item.Width = frame.Width;
        item.Height = frame.Height;
        item.Owner = owner;
        pending.Add(item);
    }

    private static void QueuePixelsSubset(List<PendingEvidence> pending, string name, CapturedFrame frame, int x, int y, int width, int height, List<string> owner)
    {
        if (frame == null || frame.Pixels == null || frame.Width <= 0 || frame.Height <= 0) return;
        x = Math.Max(0, Math.Min(x, frame.Width - 1));
        y = Math.Max(0, Math.Min(y, frame.Height - 1));
        width = Math.Max(0, Math.Min(width, frame.Width - x));
        height = Math.Max(0, Math.Min(height, frame.Height - y));
        if (width <= 0 || height <= 0) return;
        PendingEvidence item = new PendingEvidence();
        item.Name = name;
        item.Width = width;
        item.Height = height;
        item.Pixels = new byte[width * height * 4];
        for (int row = 0; row < height; row++)
        {
            int source = ((y + row) * frame.Width + x) * 4;
            Array.Copy(frame.Pixels, source, item.Pixels, row * width * 4, width * 4);
        }
        item.Owner = owner;
        pending.Add(item);
    }

    private static void QueueWindow(List<PendingEvidence> pending, string name, RECT rect, List<string> owner)
    {
        if (rect.Right <= rect.Left || rect.Bottom <= rect.Top) return;
        PendingEvidence item = new PendingEvidence();
        item.Name = name;
        item.Window = true;
        item.Rect = rect;
        item.Owner = owner;
        pending.Add(item);
    }

    private static void FlushEvidence(List<PendingEvidence> pending, string directory, List<string> evidence)
    {
        for (int index = 0; index < pending.Count; index++)
        {
            PendingEvidence item = pending[index];
            bool written;
            if (item.Window)
            {
                written = SaveScreenRect(directory, item.Name, item.Rect);
            }
            else
            {
                CapturedFrame frame = new CapturedFrame();
                frame.Width = item.Width;
                frame.Height = item.Height;
                frame.Pixels = item.Pixels;
                written = SavePixels(directory, item.Name, frame);
            }
            if (written)
            {
                if (item.Owner != null) item.Owner.Add(item.Name);
                evidence.Add(item.Name);
            }
        }
        pending.Clear();
    }

    private static bool SavePixels(string directory, string name, CapturedFrame frame)
    {
        try
        {
            if (frame == null || frame.Pixels == null || frame.Width <= 0 || frame.Height <= 0) return false;
            Directory.CreateDirectory(directory);
            byte[] copy = (byte[])frame.Pixels.Clone();
            for (int index = 3; index < copy.Length; index += 4) copy[index] = 255;
            using (Bitmap bitmap = new Bitmap(frame.Width, frame.Height, PixelFormat.Format32bppRgb))
            {
                BitmapData data = bitmap.LockBits(new Rectangle(0, 0, frame.Width, frame.Height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                try
                {
                    for (int row = 0; row < frame.Height; row++)
                    {
                        Marshal.Copy(copy, row * frame.Width * 4, new IntPtr(data.Scan0.ToInt64() + row * data.Stride), frame.Width * 4);
                    }
                }
                finally { bitmap.UnlockBits(data); }
                bitmap.Save(Path.Combine(directory, name), ImageFormat.Png);
            }
            return true;
        }
        catch { return false; }
    }

    private static bool SavePixelsSubset(string directory, string name, CapturedFrame frame, int x, int y, int width, int height)
    {
        try
        {
            if (frame == null || frame.Pixels == null || frame.Width <= 0 || frame.Height <= 0) return false;
            x = Math.Max(0, Math.Min(x, frame.Width - 1));
            y = Math.Max(0, Math.Min(y, frame.Height - 1));
            width = Math.Max(0, Math.Min(width, frame.Width - x));
            height = Math.Max(0, Math.Min(height, frame.Height - y));
            if (width <= 0 || height <= 0) return false;
            Directory.CreateDirectory(directory);
            byte[] row = new byte[width * 4];
            using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
            {
                BitmapData data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                try
                {
                    for (int index = 0; index < height; index++)
                    {
                        int source = ((y + index) * frame.Width + x) * 4;
                        Array.Copy(frame.Pixels, source, row, 0, row.Length);
                        for (int alpha = 3; alpha < row.Length; alpha += 4) row[alpha] = 255;
                        Marshal.Copy(row, 0, new IntPtr(data.Scan0.ToInt64() + index * data.Stride), row.Length);
                    }
                }
                finally { bitmap.UnlockBits(data); }
                bitmap.Save(Path.Combine(directory, name), ImageFormat.Png);
            }
            return true;
        }
        catch { return false; }
    }

    private static bool SaveScreenRect(string directory, string name, RECT rect)
    {
        try
        {
            int screenWidth = GetSystemMetrics(0);
            int screenHeight = GetSystemMetrics(1);
            int left = Math.Max(rect.Left, 0);
            int top = Math.Max(rect.Top, 0);
            int right = Math.Min(rect.Right, screenWidth);
            int bottom = Math.Min(rect.Bottom, screenHeight);
            int width = right - left;
            int height = bottom - top;
            if (width <= 0 || height <= 0) return false;
            Directory.CreateDirectory(directory);
            using (Bitmap bitmap = new Bitmap(width, height))
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                graphics.CopyFromScreen(left, top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                bitmap.Save(Path.Combine(directory, name), ImageFormat.Png);
            }
            return true;
        }
        catch { return false; }
    }

    private static Dictionary<string,object> StatsJson(Stats stats)
    {
        Dictionary<string,object> value = new Dictionary<string,object>();
        value["count"] = stats.Count;
        value["paper"] = Math.Round(stats.Paper, 4);
        value["dark"] = Math.Round(stats.Dark, 4);
        value["white"] = Math.Round(stats.White, 4);
        value["black"] = Math.Round(stats.Black, 4);
        value["other"] = Math.Round(stats.Other, 4);
        value["edge"] = Math.Round(stats.Edge, 5);
        value["ink"] = Math.Round(stats.Ink, 5);
        value["grid"] = Math.Round(stats.Grid, 4);
        value["gridX"] = stats.GridX;
        value["gridY"] = stats.GridY;
        value["std"] = Math.Round(stats.StdLuma, 3);
        value["meanR"] = Math.Round(stats.MeanR, 2);
        value["meanG"] = Math.Round(stats.MeanG, 2);
        value["meanB"] = Math.Round(stats.MeanB, 2);
        return value;
    }

    private static int[] RectJson(RECT rect)
    {
        return new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
    }

    private static int[] RegionJson(Region region)
    {
        return new int[] { region.X, region.Y, region.Width, region.Height };
    }

    private static Dictionary<string,object> GeometryJson(FrameGeometry geometry)
    {
        Dictionary<string,object> value = new Dictionary<string,object>();
        value["window"] = RectJson(geometry.Window);
        value["capture"] = RectJson(geometry.Capture);
        value["full"] = RegionJson(geometry.Full);
        value["title"] = RegionJson(geometry.Title);
        value["menu"] = RegionJson(geometry.Menu);
        value["content"] = RegionJson(geometry.Content);
        value["relativeTo"] = "capture";
        value["dpiScalePercent"] = geometry.ScalePercent;
        value["main"] = geometry.Main;
        value["clipped"] = geometry.Clipped;
        value["topAvailable"] = geometry.TopAvailable;
        return value;
    }

    private static int CountOver(List<double> values, double threshold)
    {
        int count = 0;
        for (int index = 0; index < values.Count; index++) if (values[index] > threshold) count++;
        return count;
    }
}
'@
}

function Write-JsonLine([object] $value) {
    [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 10))
    [Console]::Out.Flush()
}

if ($SelfTest) {
    $result = [StartupContinuityProbe]::SelfTest()
    Write-JsonLine $result
    if ($result.ok) { exit 0 } else { exit 1 }
}

if ($Benchmark) {
    if ($IntervalMs -lt 1) { $IntervalMs = 8 }
    $result = [StartupContinuityProbe]::Benchmark(120, $IntervalMs)
    Write-JsonLine $result
    if ($result.ok) { exit 0 } else { exit 1 }
}

$repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (-not $Exe) {
    Write-JsonLine @{ event = 'probe-error'; message = 'Exe is required'; probe = 'startup-continuity/1' }
    exit 2
}
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) {
    Write-JsonLine @{ event = 'probe-error'; message = 'Exe does not exist'; path = $Exe; probe = 'startup-continuity/1' }
    exit 2
}
$exePath = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $Exe).Path)
$themeValue = $Theme.ToLowerInvariant()
$expectedTheme = ''
$preferenceTheme = ''
switch ($themeValue) {
    'paper' { $expectedTheme = 'paper'; $preferenceTheme = 'paper' }
    'light' { $expectedTheme = 'paper'; $preferenceTheme = 'paper' }
    'dark'  { $expectedTheme = 'dark'; $preferenceTheme = 'night' }
    'night' { $expectedTheme = 'dark'; $preferenceTheme = 'night' }
    'auto'  { $expectedTheme = ''; $preferenceTheme = '' }
    ''      { $expectedTheme = ''; $preferenceTheme = '' }
    default { Write-JsonLine @{ event = 'probe-error'; message = 'Theme must be paper, light, dark, night or auto'; probe = 'startup-continuity/1' }; exit 2 }
}
if ($IntervalMs -lt 1) { $IntervalMs = 8 }
if ($TimeoutMs -lt 1000) { $TimeoutMs = 1000 }

$runRoot = if ($Output) { [System.IO.Path]::GetFullPath($Output) } else { Join-Path $repo ('test-results\startup-continuity\' + $stamp) }
$evidenceDir = Join-Path $runRoot 'evidence'
[void][System.IO.Directory]::CreateDirectory($runRoot)
[void][System.IO.Directory]::CreateDirectory($evidenceDir)

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('inkstone-continuity-' + $stamp + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$profile = Join-Path $fixtureRoot 'profile'
$workspace = Join-Path $fixtureRoot 'workspace'
[void][System.IO.Directory]::CreateDirectory($profile)
[void][System.IO.Directory]::CreateDirectory($workspace)
$samplePath = Join-Path $workspace 'startup-continuity-sample.md'
$sampleText = "# Startup continuity sample`r`n`r`n" + ("This isolated document is opened only by the startup continuity probe.`r`n`r`n" * 24)
[System.IO.File]::WriteAllText($samplePath, $sampleText, [System.Text.UTF8Encoding]::new($false))
if ($preferenceTheme) {
    $preferences = @{ version = 1; preferences = @{ theme = $preferenceTheme; uiLanguage = 'zh-CN' }; recent = @(); lastDocumentPath = $null }
    [System.IO.File]::WriteAllText((Join-Path $profile 'preferences.json'), ($preferences | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
}
if ($AppArgs.Count -eq 0) { $AppArgs = @($samplePath) }

if ($DryRun) {
    $environment = [StartupContinuityProbe]::EnvironmentInfo()
    Write-JsonLine ([ordered]@{
        event = 'dry-run'; probe = 'startup-continuity/1'; launch = $false; exe = $exePath
        args = @($AppArgs); theme = $expectedTheme; intervalMs = $IntervalMs; timeoutMs = $TimeoutMs
        output = $runRoot; evidence = (-not $NoEvidence); fixture = $fixtureRoot
        environment = $environment
    })
    try { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction Stop } catch { }
    exit 0
}

$resultPath = Join-Path $runRoot 'result.json'
$timelinePath = Join-Path $runRoot 'timeline.jsonl'
try {
    $result = [StartupContinuityProbe]::Run(
        $exePath, [string[]]$AppArgs, $workspace, $profile, $workspace, $evidenceDir,
        $expectedTheme, $TimeoutMs, $IntervalMs, $PostReadyMs, $CloseTimeoutMs,
        (-not $NoEvidence), $NoClose.IsPresent
    )
    $result['theme'] = $themeValue
    $result['fixture'] = [ordered]@{ root = $fixtureRoot; profile = $profile; workspace = $workspace }
    $result['timelinePath'] = $timelinePath
    $result['resultPath'] = $resultPath
    $result['evidenceDir'] = $evidenceDir
    $result['executableSha256'] = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $writer = [System.IO.StreamWriter]::new($timelinePath, $false, [System.Text.UTF8Encoding]::new($false))
    try {
        foreach ($sample in @($result['samples'])) { $writer.WriteLine(($sample | ConvertTo-Json -Compress -Depth 8)) }
    } finally { $writer.Dispose() }
    [void]$result.Remove('samples')
    $summary = [ordered]@{
        schema = $result['schema']; probe = $result['probe']; status = $result['status']
        startedAt = $result['startedAt']; finishedAt = $result['finishedAt']; durationMs = $result['durationMs']
        executable = $exePath; executableSha256 = $result['executableSha256']; pid = $result['pid']
        processPathVerified = $result['processPathVerified']; exitCode = $result['exitCode']; cleanup = $result['cleanup']
        fixture = $result['fixture']
        theme = $themeValue; expectedTheme = $expectedTheme
        metrics = $result['metrics']; violations = $result['violations']; warnings = $result['warnings']
        windowChanges = $result['windowChanges']; evidence = $result['evidence']
        timelinePath = $timelinePath; resultPath = $resultPath; evidenceDir = $evidenceDir
        limitations = $result['limitations']
    }
    [System.IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Depth 12 -Compress), [System.Text.UTF8Encoding]::new($false))
    Write-JsonLine $summary
    if ($result['status'] -eq 'ok') { exit 0 }
    if ($result['status'] -eq 'flicker') { exit 1 }
    exit 2
} catch {
    Write-JsonLine @{ event = 'probe-error'; message = $_.Exception.ToString(); probe = 'startup-continuity/1' }
    exit 2
} finally {
    $cleanupValue = ''
    if ($result) { $cleanupValue = [string]$result['cleanup'] }
    $safeToRemove = @('closed-verified', 'killed-verified', 'already-exited', 'not-needed') -contains $cleanupValue
    if (-not $KeepFixture -and -not $NoClose -and $safeToRemove -and (Test-Path -LiteralPath $fixtureRoot)) {
        try { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction Stop } catch { }
    }
}
