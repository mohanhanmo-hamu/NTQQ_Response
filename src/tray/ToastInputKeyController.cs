using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace QQToastTray
{
    /// <summary>
    /// Enforces deterministic Enter / Shift+Enter / Ctrl+Enter behavior inside our
    /// Win11 Toast quick-reply text input (hosted by ShellExperienceHost.exe) so that
    /// pressing Enter never alternates unpredictably between newline and send.
    ///
    /// Safety guarantees:
    ///  - Never runs UI Automation inside WH_KEYBOARD_LL (zero hook-timeout risk).
    ///  - Only intercepts VK_RETURN when foreground is ShellExperienceHost AND focus is
    ///    verified to be inside our Toast's reply Edit box.
    ///  - Passes VK_RETURN through untouched whenever a CJK IME candidate popup is open.
    /// </summary>
    public class ToastInputKeyController : IDisposable
    {
        private const uint VK_RETURN = 0x0D;
        private const int VK_SHIFT = 0x10;
        private const int VK_CONTROL = 0x11;
        private const int VK_MENU = 0x12; // Alt
        private const ushort VK_LSHIFT = 0xA0;
        private const ulong MAGIC_EXTRA_INFO = 0x51515452UL; // "QQTR"

        private readonly AppConfig _config;
        private readonly RotatingLogger _logger;
        private readonly Func<bool> _hasActiveOrRecentToast;

        private IntPtr _kbHook = IntPtr.Zero;
        private IntPtr _focusEventHook = IntPtr.Zero;
        private IntPtr _fgEventHook = IntPtr.Zero;

        // Keep strong references to delegates passed to unmanaged Win32 hooks
        private NativeMethods.LowLevelKeyboardProc _kbProc;
        private NativeMethods.WinEventDelegate _winEventProc;

        private readonly object _uiaLock = new object();
        private AutomationElement _cachedEditElement;
        private AutomationElement _cachedSendButton;
        private volatile bool _inOurToastEdit = false;
        private int _probePending = 0;

        // Cached ShellExperienceHost / TextInputHost PIDs to avoid Process lookup per keypress
        private volatile uint _shellHostPid = 0;
        private volatile uint _textInputHostPid = 0;
        private int _lastPidRefreshTick = 0;

        private volatile bool _swallowNextReturnKeyUp = false;
        private volatile bool _disposed = false;
        private int _invokingSend = 0;
        private int _lastSendInvokeTick = 0;

        public bool IsUserTypingInToast
        {
            get { return _inOurToastEdit && IsForegroundShellExperienceHost(); }
        }

        public ToastInputKeyController(AppConfig config, RotatingLogger logger, Func<bool> hasActiveOrRecentToast)
        {
            _config = config;
            _logger = logger;
            _hasActiveOrRecentToast = hasActiveOrRecentToast;
        }

        public void Start()
        {
            if (_disposed || _kbHook != IntPtr.Zero) return;

            RefreshSystemHostPids(true);

            _kbProc = KeyboardHookCallback;
            _winEventProc = WinEventCallback;

            try
            {
                IntPtr hMod = NativeMethods.GetModuleHandle(null);
                _kbHook = NativeMethods.SetWindowsHookEx(NativeMethods.WH_KEYBOARD_LL, _kbProc, hMod, 0);
                if (_kbHook == IntPtr.Zero)
                {
                    _logger.Write("ToastInputKeyController: SetWindowsHookEx failed, err=" + Marshal.GetLastWin32Error());
                }
            }
            catch (Exception ex)
            {
                _logger.Write("ToastInputKeyController hook error: " + ex.Message);
            }

            try
            {
                uint flags = NativeMethods.WINEVENT_OUTOFCONTEXT | NativeMethods.WINEVENT_SKIPOWNPROCESS;
                _focusEventHook = NativeMethods.SetWinEventHook(
                    NativeMethods.EVENT_OBJECT_FOCUS,
                    NativeMethods.EVENT_OBJECT_FOCUS,
                    IntPtr.Zero,
                    _winEventProc,
                    0,
                    0,
                    flags);

                _fgEventHook = NativeMethods.SetWinEventHook(
                    NativeMethods.EVENT_SYSTEM_FOREGROUND,
                    NativeMethods.EVENT_SYSTEM_FOREGROUND,
                    IntPtr.Zero,
                    _winEventProc,
                    0,
                    0,
                    flags);
            }
            catch (Exception ex)
            {
                _logger.Write("ToastInputKeyController WinEventHook error: " + ex.Message);
            }
        }

        private void RefreshSystemHostPids(bool force)
        {
            int now = Environment.TickCount;
            if (!force && unchecked(now - _lastPidRefreshTick) < 10000) return;
            _lastPidRefreshTick = now;

            try
            {
                var shellProcs = Process.GetProcessesByName("ShellExperienceHost");
                uint spid = shellProcs.Length > 0 ? (uint)shellProcs[0].Id : 0;
                for (int i = 0; i < shellProcs.Length; i++) shellProcs[i].Dispose();
                _shellHostPid = spid;
            }
            catch { }

            try
            {
                var tiProcs = Process.GetProcessesByName("TextInputHost");
                uint tpid = tiProcs.Length > 0 ? (uint)tiProcs[0].Id : 0;
                for (int i = 0; i < tiProcs.Length; i++) tiProcs[i].Dispose();
                _textInputHostPid = tpid;
            }
            catch { }
        }

        private bool IsForegroundShellExperienceHost()
        {
            IntPtr fg = NativeMethods.GetForegroundWindow();
            if (fg == IntPtr.Zero) return false;

            uint pid;
            NativeMethods.GetWindowThreadProcessId(fg, out pid);
            if (pid == 0) return false;

            if (_shellHostPid != 0 && pid == _shellHostPid) return true;

            // Only re-check occasionally in case ShellExperienceHost restarted
            int now = Environment.TickCount;
            if (unchecked(now - _lastPidRefreshTick) >= 10000)
            {
                RefreshSystemHostPids(false);
                return _shellHostPid != 0 && pid == _shellHostPid;
            }
            return false;
        }

        private void WinEventCallback(
            IntPtr hWinEventHook,
            uint eventType,
            IntPtr hwnd,
            int idObject,
            int idChild,
            uint dwEventThread,
            uint dwmsEventTime)
        {
            if (_disposed || !_config.Enabled) return;

            if (hwnd == IntPtr.Zero)
            {
                ClearFocusCache();
                return;
            }

            uint pid;
            NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
            if (_shellHostPid == 0 || pid != _shellHostPid)
            {
                if (unchecked(Environment.TickCount - _lastPidRefreshTick) >= 10000)
                {
                    RefreshSystemHostPids(false);
                }
                if (_shellHostPid == 0 || pid != _shellHostPid)
                {
                    ClearFocusCache();
                    return;
                }
            }

            // Schedule a coalesced background UIA check (never block UI thread)
            if (Interlocked.Exchange(ref _probePending, 1) == 0)
            {
                ThreadPool.QueueUserWorkItem(_ => ProbeFocusedToastElement());
            }
        }

        private void ClearFocusCache()
        {
            _inOurToastEdit = false;
            lock (_uiaLock)
            {
                _cachedEditElement = null;
                _cachedSendButton = null;
            }
        }

        private void ProbeFocusedToastElement()
        {
            Interlocked.Exchange(ref _probePending, 0);
            if (_disposed || !_config.Enabled) return;

            try
            {
                if (!IsForegroundShellExperienceHost())
                {
                    ClearFocusCache();
                    return;
                }

                AutomationElement focused = AutomationElement.FocusedElement;
                if (focused == null || focused.Current.ControlType != ControlType.Edit)
                {
                    ClearFocusCache();
                    return;
                }

                AutomationElement sendBtn;
                if (TryVerifyOurToastContainer(focused, out sendBtn))
                {
                    lock (_uiaLock)
                    {
                        _cachedEditElement = focused;
                        _cachedSendButton = sendBtn;
                    }
                    _inOurToastEdit = true;
                }
                else
                {
                    ClearFocusCache();
                }
            }
            catch
            {
                ClearFocusCache();
            }
        }

        private bool TryVerifyOurToastContainer(AutomationElement editElement, out AutomationElement sendButton)
        {
            sendButton = null;
            try
            {
                string editName = "";
                try { editName = editElement.Current.Name ?? ""; } catch { }

                bool placeholderMatchesOurs =
                    editName.IndexOf("Enter发送", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    editName.IndexOf("Ctrl+Enter", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    editName.IndexOf("直接回复 ", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    editName.IndexOf("回复 ", StringComparison.OrdinalIgnoreCase) >= 0;

                TreeWalker walker = TreeWalker.ControlViewWalker;
                AutomationElement cur = editElement;

                for (int depth = 0; depth < 10 && cur != null; depth++)
                {
                    AutomationElement parent = null;
                    try { parent = walker.GetParent(cur); } catch { break; }
                    if (parent == null || parent == AutomationElement.RootElement) break;

                    // Look for our "发送" button inside this container
                    var btnCond = new AndCondition(
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                        new PropertyCondition(AutomationElement.NameProperty, "发送"));
                    AutomationElement foundBtn = null;
                    try { foundBtn = parent.FindFirst(TreeScope.Descendants, btnCond); } catch { }

                    if (foundBtn != null)
                    {
                        if (placeholderMatchesOurs)
                        {
                            sendButton = foundBtn;
                            return true;
                        }

                        // Also check if container mentions our app display name or if we have an active/recent toast
                        bool hasAppIdentity = false;
                        try
                        {
                            var texts = parent.FindAll(
                                TreeScope.Descendants,
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                            for (int i = 0; i < texts.Count; i++)
                            {
                                string t = texts[i].Current.Name ?? "";
                                if (t.IndexOf("QQ (快捷回复)", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                    t.IndexOf("QQ 快捷回复助手", StringComparison.OrdinalIgnoreCase) >= 0)
                                {
                                    hasAppIdentity = true;
                                    break;
                                }
                            }
                        }
                        catch { }

                        if (hasAppIdentity || (_hasActiveOrRecentToast != null && _hasActiveOrRecentToast()))
                        {
                            sendButton = foundBtn;
                            return true;
                        }
                    }

                    cur = parent;
                }
            }
            catch { }
            return false;
        }

        private bool IsImeCandidateWindowVisible()
        {
            uint tiPid = _textInputHostPid;

            // 1. Fast check for Windows 11 native Microsoft Pinyin / TSF candidate popup (TextInputHost.exe CoreWindow)
            //    Using FindWindowEx directly on "Windows.UI.Core.CoreWindow" is < 0.1ms and sees immersive bands.
            if (tiPid != 0)
            {
                try
                {
                    IntPtr cur = IntPtr.Zero;
                    int guard = 0;
                    while (guard++ < 32)
                    {
                        cur = NativeMethods.FindWindowEx(IntPtr.Zero, cur, "Windows.UI.Core.CoreWindow", null);
                        if (cur == IntPtr.Zero) break;

                        uint pid;
                        NativeMethods.GetWindowThreadProcessId(cur, out pid);
                        if (pid != tiPid) continue;
                        if (!NativeMethods.IsWindowVisible(cur)) continue;

                        int cloaked = 0;
                        if (NativeMethods.DwmGetWindowAttribute(cur, NativeMethods.DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0)
                        {
                            continue;
                        }

                        RECT r;
                        if (NativeMethods.GetWindowRect(cur, out r))
                        {
                            int w = r.Right - r.Left;
                            int h = r.Bottom - r.Top;
                            // Candidate popup is a compact floating bar, never a full-screen overlay
                            if (w > 16 && h > 16 && w < 1400 && h < 500)
                            {
                                return true;
                            }
                        }
                    }
                }
                catch { }
            }

            // 2. Check common third-party Chinese IME candidate windows (Sogou, WeType, QQ Pinyin, Baidu, Rime/Weasel, Legacy MSCTF)
            bool found = false;
            StringBuilder cls = new StringBuilder(128);

            try
            {
                NativeMethods.EnumWindows((hWnd, lParam) =>
                {
                    if (!NativeMethods.IsWindowVisible(hWnd)) return true;

                    int cloaked = 0;
                    if (NativeMethods.DwmGetWindowAttribute(hWnd, NativeMethods.DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0)
                    {
                        return true;
                    }

                    RECT r;
                    if (!NativeMethods.GetWindowRect(hWnd, out r)) return true;
                    int w = r.Right - r.Left;
                    int h = r.Bottom - r.Top;
                    if (w <= 16 || h <= 16 || w >= 1400 || h >= 500) return true;

                    cls.Clear();
                    NativeMethods.GetClassName(hWnd, cls, cls.Capacity);
                    string clsName = cls.ToString();
                    if (clsName.Length > 0)
                    {
                        if (clsName.StartsWith("SoPY_", StringComparison.OrdinalIgnoreCase) ||
                            clsName.IndexOf("Sogou_Candidate", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            clsName.IndexOf("WeType", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            clsName.IndexOf("QQPinyin", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            clsName.IndexOf("BaiduIME", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            clsName.IndexOf("WeaselCandidate", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            clsName == "MSCTFIME UI" ||
                            clsName == "CiceroUIWndFrame")
                        {
                            found = true;
                            return false;
                        }
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }

            return found;
        }

        private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0 && !_disposed && _config.Enabled)
                {
                    int msg = wParam.ToInt32();
                    if (msg == NativeMethods.WM_KEYDOWN || msg == NativeMethods.WM_SYSKEYDOWN ||
                        msg == NativeMethods.WM_KEYUP || msg == NativeMethods.WM_SYSKEYUP)
                    {
                        KBDLLHOOKSTRUCT kb = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));

                        if (kb.vkCode == VK_RETURN)
                        {
                            // Never re-intercept our own synthesized Shift+Enter keystrokes
                            if (kb.dwExtraInfo.ToUInt64() == MAGIC_EXTRA_INFO)
                            {
                                return NativeMethods.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                            }

                            bool isKeyUp = (msg == NativeMethods.WM_KEYUP || msg == NativeMethods.WM_SYSKEYUP);
                            if (isKeyUp)
                            {
                                if (_swallowNextReturnKeyUp)
                                {
                                    _swallowNextReturnKeyUp = false;
                                    return (IntPtr)1;
                                }
                                return NativeMethods.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                            }

                            // Only act when user focus is confirmed inside OUR Win11 Toast Edit box
                            if (_inOurToastEdit && IsForegroundShellExperienceHost())
                            {
                                // Never steal Enter from an open IME composition/candidate window!
                                if (IsImeCandidateWindowVisible())
                                {
                                    return NativeMethods.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                                }

                                bool shiftDown = (NativeMethods.GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                                bool ctrlDown = (NativeMethods.GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
                                bool altDown = (NativeMethods.GetAsyncKeyState(VK_MENU) & 0x8000) != 0;

                                if (altDown)
                                {
                                    return NativeMethods.CallNextHookEx(_kbHook, nCode, wParam, lParam);
                                }

                                bool ctrlEnterMode = string.Equals(_config.EnterSendMode, "CtrlEnter", StringComparison.OrdinalIgnoreCase);

                                if (ctrlEnterMode)
                                {
                                    // Mode: Ctrl+Enter 发送 / Enter 换行
                                    if (ctrlDown && !shiftDown)
                                    {
                                        _swallowNextReturnKeyUp = true;
                                        ThreadPool.QueueUserWorkItem(_ => InvokeToastSendButton());
                                        return (IntPtr)1;
                                    }
                                    if (!ctrlDown && !shiftDown)
                                    {
                                        // Convert bare Enter -> Shift+Enter so ShellExperienceHost ALWAYS inserts a newline
                                        // and NEVER accidentally triggers hint-inputId submit.
                                        _swallowNextReturnKeyUp = true;
                                        ThreadPool.QueueUserWorkItem(_ => SendSynthesizedShiftEnter());
                                        return (IntPtr)1;
                                    }
                                    // Shift+Enter passes through naturally as newline
                                }
                                else
                                {
                                    // Default Mode: Enter 发送 / Shift+Enter 换行
                                    if (!shiftDown)
                                    {
                                        // Both bare Enter and Ctrl+Enter deterministically send
                                        _swallowNextReturnKeyUp = true;
                                        ThreadPool.QueueUserWorkItem(_ => InvokeToastSendButton());
                                        return (IntPtr)1;
                                    }
                                    // Shift+Enter passes through naturally as newline (never triggers hint-inputId submit)
                                }
                            }
                        }
                    }
                }
            }
            catch { }

            return NativeMethods.CallNextHookEx(_kbHook, nCode, wParam, lParam);
        }

        private void InvokeToastSendButton()
        {
            int nowTick = Environment.TickCount;
            if (unchecked(nowTick - _lastSendInvokeTick) < 600) return;
            if (Interlocked.CompareExchange(ref _invokingSend, 1, 0) != 0) return;

            try
            {
                AutomationElement edit;
                AutomationElement sendBtn;
                lock (_uiaLock)
                {
                    edit = _cachedEditElement;
                    sendBtn = _cachedSendButton;
                }

                // Refresh UIA elements if needed
                if (edit == null || sendBtn == null)
                {
                    AutomationElement focused = AutomationElement.FocusedElement;
                    if (focused != null && focused.Current.ControlType == ControlType.Edit)
                    {
                        AutomationElement refreshedBtn;
                        if (TryVerifyOurToastContainer(focused, out refreshedBtn))
                        {
                            edit = focused;
                            sendBtn = refreshedBtn;
                            lock (_uiaLock)
                            {
                                _cachedEditElement = edit;
                                _cachedSendButton = sendBtn;
                            }
                        }
                    }
                }

                if (sendBtn == null) return;

                // Ignore empty / whitespace-only Enter presses so the banner stays open instead of dismissing
                if (edit != null)
                {
                    object valPatternObj;
                    if (edit.TryGetCurrentPattern(ValuePattern.Pattern, out valPatternObj))
                    {
                        var valPattern = valPatternObj as ValuePattern;
                        if (valPattern != null)
                        {
                            string currentText = valPattern.Current.Value ?? "";
                            if (string.IsNullOrWhiteSpace(currentText))
                            {
                                return;
                            }
                        }
                    }
                }

                object invokeObj;
                if (sendBtn.TryGetCurrentPattern(InvokePattern.Pattern, out invokeObj))
                {
                    var invoker = invokeObj as InvokePattern;
                    if (invoker != null)
                    {
                        _lastSendInvokeTick = Environment.TickCount;
                        invoker.Invoke();
                        ClearFocusCache();
                        return;
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.Write("InvokeToastSendButton notice: " + ex.Message);
            }
            finally
            {
                Interlocked.Exchange(ref _invokingSend, 0);
            }
        }

        private static void SendSynthesizedShiftEnter()
        {
            try
            {
                var inputs = new INPUT[4];
                UIntPtr extra = new UIntPtr(MAGIC_EXTRA_INFO);

                inputs[0].type = NativeMethods.INPUT_KEYBOARD;
                inputs[0].u.ki.wVk = VK_LSHIFT;
                inputs[0].u.ki.dwFlags = 0;
                inputs[0].u.ki.dwExtraInfo = extra;

                inputs[1].type = NativeMethods.INPUT_KEYBOARD;
                inputs[1].u.ki.wVk = (ushort)VK_RETURN;
                inputs[1].u.ki.dwFlags = 0;
                inputs[1].u.ki.dwExtraInfo = extra;

                inputs[2].type = NativeMethods.INPUT_KEYBOARD;
                inputs[2].u.ki.wVk = (ushort)VK_RETURN;
                inputs[2].u.ki.dwFlags = NativeMethods.KEYEVENTF_KEYUP;
                inputs[2].u.ki.dwExtraInfo = extra;

                inputs[3].type = NativeMethods.INPUT_KEYBOARD;
                inputs[3].u.ki.wVk = VK_LSHIFT;
                inputs[3].u.ki.dwFlags = NativeMethods.KEYEVENTF_KEYUP;
                inputs[3].u.ki.dwExtraInfo = extra;

                NativeMethods.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            }
            catch { }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            ClearFocusCache();

            try { if (_kbHook != IntPtr.Zero) { NativeMethods.UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; } } catch { }
            try { if (_focusEventHook != IntPtr.Zero) { NativeMethods.UnhookWinEvent(_focusEventHook); _focusEventHook = IntPtr.Zero; } } catch { }
            try { if (_fgEventHook != IntPtr.Zero) { NativeMethods.UnhookWinEvent(_fgEventHook); _fgEventHook = IntPtr.Zero; } } catch { }
        }
    }
}
