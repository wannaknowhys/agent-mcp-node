/* UI Automation native layer for the desktop controller.
   Implements uia-tree / uia-find / uia-invoke / uia-set-value / uia-focus
   over IUIAutomation COM. Upstream v0.1.0 sources stay untouched; this
   file is dispatched from private-main.c for methods starting "uia-". */
#include "upstream-v0.1.0/cu.h"
#include <windows.h>
#include <objbase.h>
#include <UIAutomation.h>
#include <oleauto.h>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <exception>
#include <new>
#include <string>
#include <vector>

extern "C" {
#include "upstream-v0.1.0/json.h"
#include "upstream-v0.1.0/rpc.h"
}
#include "uia.h"

namespace {

const size_t kMaxTextChars = 500;
const size_t kMaxBstrMatchChars = 4096;
const int kMaxSearchDepth = 40;
const int kMaxSearchVisited = 20000;
const int kMaxTopLevelWindows = 1000;
const size_t kMaxAmbiguousCandidates = 10;
const DWORD kComTimeoutMs = 2000;
const ULONGLONG kSearchDeadlineMs = 12000;
const ULONGLONG kTreeDeadlineMs = 15000;
const double kMaxHwndValue = 4294967295.0; // UINT32_MAX

template <typename T>
struct ComPtr {
    T *p = nullptr;
    ComPtr() = default;
    explicit ComPtr(T *v) : p(v) {}
    ~ComPtr() { reset(); }
    ComPtr(const ComPtr &) = delete;
    ComPtr &operator=(const ComPtr &) = delete;
    ComPtr(ComPtr &&o) noexcept : p(o.p) { o.p = nullptr; }
    ComPtr &operator=(ComPtr &&o) noexcept {
        if (this != &o) { reset(o.p); o.p = nullptr; }
        return *this;
    }
    void reset(T *v = nullptr) {
        if (p) p->Release();
        p = v;
    }
    T *get() const { return p; }
    T *operator->() const { return p; }
    T **put() {
        reset();
        return &p;
    }
    explicit operator bool() const { return p != nullptr; }
};

std::wstring utf8_to_wide(const char *s) {
    if (!s || !*s) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, nullptr, 0);
    if (n <= 1) return std::wstring();
    std::wstring w((size_t)n - 1, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s, -1, &w[0], n);
    return w;
}

std::string wide_to_utf8_len(const wchar_t *s, size_t len, size_t max_chars = kMaxTextChars,
                             bool *truncated_out = nullptr) {
    if (truncated_out) *truncated_out = false;
    if (!s || !len) return std::string();
    if (len > max_chars) {
        len = max_chars;
        if (truncated_out) *truncated_out = true;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, s, (int)len, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return std::string();
    std::string out((size_t)n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s, (int)len, &out[0], n, nullptr, nullptr);
    return out;
}

std::string bstr_to_utf8(BSTR b, bool *truncated_out = nullptr, size_t max_chars = kMaxTextChars) {
    if (truncated_out) *truncated_out = false;
    if (!b) return std::string();
    size_t slen = SysStringLen(b);
    std::string out = wide_to_utf8_len(b, slen, max_chars, truncated_out);
    SysFreeString(b);
    return out;
}

/* Copy a BSTR into std::wstring using SysStringLen with a hard upper bound.
   Returns false (and frees b) with too_long=true when exceeding max_chars. */
bool bstr_to_wide_bounded(BSTR b, std::wstring &out, bool &too_long,
                          size_t max_chars = kMaxBstrMatchChars) {
    too_long = false;
    out.clear();
    if (!b) return true;
    size_t slen = SysStringLen(b);
    if (slen > max_chars) {
        too_long = true;
        SysFreeString(b);
        return false;
    }
    out.assign(b, slen);
    SysFreeString(b);
    return true;
}

std::wstring lower_wide(std::wstring s) {
    for (auto &c : s) c = (wchar_t)towlower(c);
    return s;
}

const char *control_type_name(CONTROLTYPEID id) {
    switch (id) {
        case UIA_ButtonControlTypeId: return "Button";
        case UIA_CalendarControlTypeId: return "Calendar";
        case UIA_CheckBoxControlTypeId: return "CheckBox";
        case UIA_ComboBoxControlTypeId: return "ComboBox";
        case UIA_EditControlTypeId: return "Edit";
        case UIA_HyperlinkControlTypeId: return "Hyperlink";
        case UIA_ImageControlTypeId: return "Image";
        case UIA_ListItemControlTypeId: return "ListItem";
        case UIA_ListControlTypeId: return "List";
        case UIA_MenuControlTypeId: return "Menu";
        case UIA_MenuBarControlTypeId: return "MenuBar";
        case UIA_MenuItemControlTypeId: return "MenuItem";
        case UIA_ProgressBarControlTypeId: return "ProgressBar";
        case UIA_RadioButtonControlTypeId: return "RadioButton";
        case UIA_ScrollBarControlTypeId: return "ScrollBar";
        case UIA_SliderControlTypeId: return "Slider";
        case UIA_SpinnerControlTypeId: return "Spinner";
        case UIA_StatusBarControlTypeId: return "StatusBar";
        case UIA_TabControlTypeId: return "Tab";
        case UIA_TabItemControlTypeId: return "TabItem";
        case UIA_TextControlTypeId: return "Text";
        case UIA_ToolBarControlTypeId: return "ToolBar";
        case UIA_ToolTipControlTypeId: return "ToolTip";
        case UIA_TreeControlTypeId: return "Tree";
        case UIA_TreeItemControlTypeId: return "TreeItem";
        case UIA_CustomControlTypeId: return "Custom";
        case UIA_GroupControlTypeId: return "Group";
        case UIA_ThumbControlTypeId: return "Thumb";
        case UIA_DataGridControlTypeId: return "DataGrid";
        case UIA_DataItemControlTypeId: return "DataItem";
        case UIA_DocumentControlTypeId: return "Document";
        case UIA_SplitButtonControlTypeId: return "SplitButton";
        case UIA_WindowControlTypeId: return "Window";
        case UIA_PaneControlTypeId: return "Pane";
        case UIA_HeaderControlTypeId: return "Header";
        case UIA_HeaderItemControlTypeId: return "HeaderItem";
        case UIA_TableControlTypeId: return "Table";
        case UIA_TitleBarControlTypeId: return "TitleBar";
        case UIA_SeparatorControlTypeId: return "Separator";
        case UIA_SemanticZoomControlTypeId: return "SemanticZoom";
        case UIA_AppBarControlTypeId: return "AppBar";
        default: return "Unknown";
    }
}

bool has_pattern(IUIAutomationElement *el, PATTERNID id) {
    IUnknown *unk = nullptr;
    HRESULT hr = el->GetCurrentPattern(id, &unk);
    if (unk) unk->Release();
    return SUCCEEDED(hr) && unk != nullptr;
}

std::vector<const char *> element_patterns(IUIAutomationElement *el) {
    std::vector<const char *> out;
    if (has_pattern(el, UIA_InvokePatternId)) out.push_back("invoke");
    if (has_pattern(el, UIA_TogglePatternId)) out.push_back("toggle");
    if (has_pattern(el, UIA_SelectionItemPatternId)) out.push_back("select");
    if (has_pattern(el, UIA_ExpandCollapsePatternId)) out.push_back("expand-collapse");
    if (has_pattern(el, UIA_ValuePatternId)) out.push_back("value");
    if (has_pattern(el, UIA_RangeValuePatternId)) out.push_back("range-value");
    if (has_pattern(el, UIA_TextPatternId)) out.push_back("text");
    if (has_pattern(el, UIA_ScrollPatternId)) out.push_back("scroll");
    BOOL focusable = FALSE;
    if (SUCCEEDED(el->get_CurrentIsKeyboardFocusable(&focusable)) && focusable)
        out.push_back("focus");
    return out;
}

void kv_str(Jsb *out, const char *key, const std::string &v, bool comma = true) {
    if (comma) jsb_char(out, ',');
    jsb_kv_start(out, key);
    jsb_str(out, v.c_str());
}
void kv_bool(Jsb *out, const char *key, bool v) {
    jsb_char(out, ',');
    jsb_kv_start(out, key);
    jsb_puts(out, v ? "true" : "false");
}
void kv_int(Jsb *out, const char *key, long long v) {
    jsb_char(out, ',');
    jsb_kv_start(out, key);
    jsb_int(out, v);
}

/* Write one Element (without children) as a JSON object; caller adds
   ,"children":[...] before the closing brace when streaming a tree. */
void write_element_open(Jsb *out, IUIAutomationElement *el) {
    BSTR b = nullptr;
    bool name_truncated = false;
    std::string name, automation_id, class_name;
    if (SUCCEEDED(el->get_CurrentName(&b))) name = bstr_to_utf8(b, &name_truncated);
    b = nullptr;
    if (SUCCEEDED(el->get_CurrentAutomationId(&b))) automation_id = bstr_to_utf8(b);
    b = nullptr;
    if (SUCCEEDED(el->get_CurrentClassName(&b))) class_name = bstr_to_utf8(b);
    CONTROLTYPEID ctype = 0;
    el->get_CurrentControlType(&ctype);
    RECT rect = {0, 0, 0, 0};
    el->get_CurrentBoundingRectangle(&rect);
    BOOL enabled = FALSE, offscreen = FALSE, focused = FALSE, is_password = FALSE;
    el->get_CurrentIsEnabled(&enabled);
    el->get_CurrentIsOffscreen(&offscreen);
    el->get_CurrentHasKeyboardFocus(&focused);
    el->get_CurrentIsPassword(&is_password);

    jsb_obj_open(out);
    kv_str(out, "name", name, false);
    kv_str(out, "controlType", control_type_name(ctype));
    kv_str(out, "automationId", automation_id);
    kv_str(out, "className", class_name);
    jsb_char(out, ',');
    jsb_kv_start(out, "rect");
    jsb_obj_open(out);
    jsb_kv_start(out, "x"); jsb_int(out, rect.left);
    kv_int(out, "y", rect.top);
    kv_int(out, "width", (long long)rect.right - rect.left);
    kv_int(out, "height", (long long)rect.bottom - rect.top);
    jsb_obj_close(out);
    kv_bool(out, "enabled", enabled != FALSE);
    kv_bool(out, "offscreen", offscreen != FALSE);
    kv_bool(out, "focused", focused != FALSE);
    kv_bool(out, "isPassword", is_password != FALSE);
    if (name_truncated) kv_bool(out, "nameTruncated", true);
    jsb_char(out, ',');
    jsb_kv_start(out, "patterns");
    jsb_arr_open(out);
    bool first = true;
    for (const char *p : element_patterns(el)) {
        if (!first) jsb_char(out, ',');
        first = false;
        jsb_str(out, p);
    }
    jsb_arr_close(out);
    jsb_char(out, ',');
    jsb_kv_start(out, "runtimeId");
    jsb_arr_open(out);
    SAFEARRAY *sa = nullptr;
    if (SUCCEEDED(el->GetRuntimeId(&sa)) && sa) {
        LONG lo = 0, hi = -1;
        SafeArrayGetLBound(sa, 1, &lo);
        SafeArrayGetUBound(sa, 1, &hi);
        bool f = true;
        for (LONG i = lo; i <= hi; i++) {
            int v = 0;
            if (SUCCEEDED(SafeArrayGetElement(sa, &i, &v))) {
                if (!f) jsb_char(out, ',');
                f = false;
                jsb_int(out, v);
            }
        }
        SafeArrayDestroy(sa);
    }
    jsb_arr_close(out);
}

void write_element_summary(Jsb *out, IUIAutomationElement *el) {
    write_element_open(out, el);
    jsb_obj_close(out);
}

struct Automation {
    ComPtr<IUIAutomation> uia;
    ComPtr<IUIAutomationTreeWalker> walker;
    bool com_owned = false;
    std::string error;

    bool init() {
        HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        com_owned = SUCCEEDED(hr);
        if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) {
            error = "CoInitializeEx failed";
            return false;
        }
        hr = CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
                              IID_IUIAutomation, (void **)uia.put());
        if (FAILED(hr) || !uia) {
            error = "failed to create CUIAutomation";
            return false;
        }
        ComPtr<IUIAutomation2> uia2;
        if (SUCCEEDED(uia->QueryInterface(IID_IUIAutomation2, (void **)uia2.put())) && uia2) {
            uia2->put_ConnectionTimeout(kComTimeoutMs);
            uia2->put_TransactionTimeout(kComTimeoutMs);
        }
        hr = uia->get_ControlViewWalker(walker.put());
        if (FAILED(hr) || !walker) {
            error = "failed to get ControlViewWalker";
            return false;
        }
        return true;
    }
    ~Automation() {
        walker.reset();
        uia.reset();
        if (com_owned) CoUninitialize();
    }
};

struct Selector {
    std::wstring name;
    std::wstring automation_id;
    std::wstring control_type;
    long long hwnd = 0;
    bool has_hwnd = false;
    std::wstring window_title;
    bool has_name = false;
    bool has_automation_id = false;
};

bool validate_hwnd_num(double v, long long &out) {
    if (!std::isfinite(v) || std::floor(v) != v || v < 1.0 || v > kMaxHwndValue) {
        return false;
    }
    out = (long long)v;
    return true;
}

bool parse_optional_hwnd(const JsonValue *obj, bool &has_hwnd, long long &hwnd, std::string &err) {
    has_hwnd = false;
    hwnd = 0;
    const JsonValue *hv = obj ? json_get(obj, "hwnd") : nullptr;
    if (!hv || hv->type == 0 /* JSON null */) return true;
    double d = 0;
    if (json_as_num(hv, &d) != 0 || !validate_hwnd_num(d, hwnd)) {
        err = "invalid hwnd: must be an integer between 1 and 4294967295";
        return false;
    }
    has_hwnd = true;
    return true;
}

bool parse_optional_bool(const JsonValue *obj, const char *key, bool def) {
    const JsonValue *v = obj ? json_get(obj, key) : nullptr;
    if (!v) return def;
    int b = 0;
    if (json_as_bool(v, &b) == 0) return b != 0;
    return def;
}

bool parse_selector(const JsonValue *params, Selector &sel, std::string &err) {
    const JsonValue *s = params ? json_get(params, "selector") : nullptr;
    if (!s || !json_is_obj(s)) {
        err = "selector is required";
        return false;
    }
    const char *name = json_as_str(json_get(s, "name"));
    const char *aid = json_as_str(json_get(s, "automationId"));
    const char *ctype = json_as_str(json_get(s, "controlType"));
    const char *wtitle = json_as_str(json_get(s, "windowTitle"));
    if (name && *name) { sel.name = utf8_to_wide(name); sel.has_name = true; }
    if (aid && *aid) { sel.automation_id = utf8_to_wide(aid); sel.has_automation_id = true; }
    if (ctype && *ctype) sel.control_type = utf8_to_wide(ctype);
    if (wtitle && *wtitle) sel.window_title = utf8_to_wide(wtitle);
    if (!parse_optional_hwnd(s, sel.has_hwnd, sel.hwnd, err)) return false;
    if (sel.has_name && sel.name.size() > kMaxBstrMatchChars) {
        err = "selector.name exceeds maximum length (4096 chars)";
        return false;
    }
    if (sel.has_automation_id && sel.automation_id.size() > kMaxBstrMatchChars) {
        err = "selector.automationId exceeds maximum length (4096 chars)";
        return false;
    }
    if (sel.window_title.size() > kMaxBstrMatchChars) {
        err = "selector.windowTitle exceeds maximum length (4096 chars)";
        return false;
    }
    if (!sel.has_name && !sel.has_automation_id) {
        err = "selector requires name or automationId";
        return false;
    }
    return true;
}

int clamp_int(const JsonValue *params, const char *key, int def, int lo, int hi) {
    double v = 0;
    if (!params || json_as_num(json_get(params, key), &v) != 0) return def;
    if (!std::isfinite(v)) return def;
    if (v < (double)lo) return lo;
    if (v > (double)hi) return hi;
    return (int)v;
}

/* Resolve the search root: explicit hwnd (never falls back to foreground),
   windowTitle substring among top-level windows (errors on ambiguity),
   consistency check when both hwnd and windowTitle are supplied,
   else foreground window (desktop as fallback). */
bool resolve_root(Automation &a, bool has_hwnd, long long hwnd, const std::wstring &window_title,
                  ComPtr<IUIAutomationElement> &root, std::string &err) {
    if (has_hwnd) {
        if (hwnd < 1 || hwnd > (long long)kMaxHwndValue) {
            err = "invalid hwnd: must be an integer between 1 and 4294967295";
            return false;
        }
        HRESULT hr = a.uia->ElementFromHandle((UIA_HWND)(uintptr_t)hwnd, root.put());
        if (FAILED(hr) || !root) {
            err = "window not found for hwnd";
            return false;
        }
        if (!window_title.empty()) {
            BSTR b = nullptr;
            std::wstring actual_title;
            bool too_long = false;
            if (SUCCEEDED(root->get_CurrentName(&b)) &&
                !bstr_to_wide_bounded(b, actual_title, too_long)) {
                err = "window title too long to verify hwnd consistency";
                return false;
            }
            if (lower_wide(actual_title).find(lower_wide(window_title)) == std::wstring::npos) {
                err = "hwnd does not match windowTitle";
                return false;
            }
        }
        return true;
    }
    if (!window_title.empty()) {
        ComPtr<IUIAutomationElement> desktop;
        if (FAILED(a.uia->GetRootElement(desktop.put())) || !desktop) {
            err = "failed to get desktop root element";
            return false;
        }
        std::wstring needle = lower_wide(window_title);
        ComPtr<IUIAutomationElement> child;
        a.walker->GetFirstChildElement(desktop.get(), child.put());
        int match_count = 0;
        int scanned = 0;
        bool scan_truncated = false;
        ComPtr<IUIAutomationElement> first_match;
        std::vector<std::string> candidates;
        while (child) {
            if (scanned >= kMaxTopLevelWindows) {
                scan_truncated = true;
                break;
            }
            scanned++;
            BSTR b = nullptr;
            std::wstring title;
            bool too_long = false;
            if (SUCCEEDED(child->get_CurrentName(&b)) &&
                bstr_to_wide_bounded(b, title, too_long) &&
                lower_wide(title).find(needle) != std::wstring::npos) {
                match_count++;
                if (candidates.size() < kMaxAmbiguousCandidates) {
                    UIA_HWND nh = nullptr;
                    child->get_CurrentNativeWindowHandle(&nh);
                    std::string t8 = wide_to_utf8_len(title.c_str(), title.size(), 120);
                    char cbuf[256];
                    snprintf(cbuf, sizeof(cbuf), "hwnd=%llu title=\"%s\"",
                             (unsigned long long)(uintptr_t)nh, t8.c_str());
                    candidates.emplace_back(cbuf);
                }
                if (match_count == 1) {
                    child->AddRef();
                    first_match.reset(child.get());
                }
            }
            ComPtr<IUIAutomationElement> next;
            a.walker->GetNextSiblingElement(child.get(), next.put());
            child.reset(next.get());
            next.p = nullptr;
        }
        if (match_count == 0) {
            err = scan_truncated
                      ? "window scan truncated before finding windowTitle; specify hwnd"
                      : "window not found for windowTitle";
            return false;
        }
        if (match_count > 1) {
            std::string list;
            for (size_t i = 0; i < candidates.size(); i++) {
                if (i) list += "; ";
                list += candidates[i];
            }
            char hbuf[160];
            snprintf(hbuf, sizeof(hbuf),
                     "ambiguous windowTitle; multiple windows matched (%d%s): ",
                     match_count, scan_truncated ? ", truncated" : "");
            err = std::string(hbuf) + list;
            return false;
        }
        if (scan_truncated) {
            err = "window scan truncated before confirming unique windowTitle; specify hwnd";
            return false;
        }
        root.reset(first_match.get());
        first_match.p = nullptr;
        return true;
    }
    HWND fg = GetForegroundWindow();
    if (fg && SUCCEEDED(a.uia->ElementFromHandle((UIA_HWND)fg, root.put())) && root)
        return true;
    if (FAILED(a.uia->GetRootElement(root.put())) || !root) {
        err = "failed to get root element";
        return false;
    }
    return true;
}

bool element_matches(IUIAutomationElement *el, const Selector &sel) {
    if (sel.has_name) {
        BSTR b = nullptr;
        std::wstring name;
        bool too_long = false;
        if (SUCCEEDED(el->get_CurrentName(&b))) {
            if (!bstr_to_wide_bounded(b, name, too_long)) return false;
        }
        if (_wcsicmp(name.c_str(), sel.name.c_str()) != 0) return false;
    }
    if (sel.has_automation_id) {
        BSTR b = nullptr;
        std::wstring aid;
        bool too_long = false;
        if (SUCCEEDED(el->get_CurrentAutomationId(&b))) {
            if (!bstr_to_wide_bounded(b, aid, too_long)) return false;
        }
        if (_wcsicmp(aid.c_str(), sel.automation_id.c_str()) != 0) return false;
    }
    if (!sel.control_type.empty()) {
        CONTROLTYPEID ctype = 0;
        el->get_CurrentControlType(&ctype);
        std::wstring actual = utf8_to_wide(control_type_name(ctype));
        if (_wcsicmp(actual.c_str(), sel.control_type.c_str()) != 0) return false;
    }
    return true;
}

struct Search {
    Automation &a;
    const Selector &sel;
    int max_collect;
    ULONGLONG deadline_tick;
    int total = 0;
    int visited = 0;
    bool truncated = false;
    std::vector<ComPtr<IUIAutomationElement>> matches;
    void walk(IUIAutomationElement *el, int depth) {
        if (!el || truncated) return;
        if (GetTickCount64() >= deadline_tick) {
            truncated = true;
            return;
        }
        if (depth > kMaxSearchDepth || visited >= kMaxSearchVisited) {
            truncated = true;
            return;
        }
        visited++;
        if (element_matches(el, sel)) {
            total++;
            if ((int)matches.size() < max_collect) {
                el->AddRef();
                matches.emplace_back(el);
            }
        }
        ComPtr<IUIAutomationElement> child;
        a.walker->GetFirstChildElement(el, child.put());
        while (child) {
            if (truncated) break;
            walk(child.get(), depth + 1);
            if (truncated) break;
            ComPtr<IUIAutomationElement> next;
            a.walker->GetNextSiblingElement(child.get(), next.put());
            child.reset(next.get());
            next.p = nullptr;
        }
    }
};

/* Find exactly one element for action ops. Returns false with err set. */
bool find_one(Automation &a, const Selector &sel,
              ComPtr<IUIAutomationElement> &out_el, std::string &err) {
    ComPtr<IUIAutomationElement> root;
    if (!resolve_root(a, sel.has_hwnd, sel.hwnd, sel.window_title, root, err)) return false;
    Search search{a, sel, 100, GetTickCount64() + kSearchDeadlineMs};
    search.walk(root.get(), 0);
    if (search.total > 1) {
        char buf[192];
        snprintf(buf, sizeof(buf),
                 "multiple elements matched (%d%s); refine selector",
                 search.total, search.truncated ? ", truncated" : "");
        err = buf;
        return false;
    }
    if (search.truncated) {
        err = "search truncated before confirming unique match; refine selector";
        return false;
    }
    if (search.total == 0) {
        err = "element not found";
        return false;
    }
    out_el.reset(search.matches[0].get());
    search.matches[0].p = nullptr;
    return true;
}

bool verify_action_target(IUIAutomationElement *el, const Selector &sel,
                          bool allow_offscreen, std::string &err) {
    BOOL enabled = FALSE;
    if (SUCCEEDED(el->get_CurrentIsEnabled(&enabled)) && !enabled) {
        err = "element is disabled";
        return false;
    }
    BOOL offscreen = FALSE;
    if (!allow_offscreen && SUCCEEDED(el->get_CurrentIsOffscreen(&offscreen)) && offscreen) {
        err = "element is offscreen; pass allowOffscreen: true to act on it";
        return false;
    }
    if (sel.has_name) {
        BSTR b = nullptr;
        std::wstring name;
        bool too_long = false;
        if (SUCCEEDED(el->get_CurrentName(&b))) {
            if (!bstr_to_wide_bounded(b, name, too_long) ||
                _wcsicmp(name.c_str(), sel.name.c_str()) != 0) {
                err = "element changed before action (name mismatch); retry find";
                return false;
            }
        }
    }
    return true;
}

struct TreeWriter {
    Automation &a;
    Jsb *out;
    int max_depth;
    int max_nodes;
    ULONGLONG deadline_tick;
    int count = 0;
    bool truncated = false;

    void write(IUIAutomationElement *el, int depth) {
        count++;
        write_element_open(out, el);
        jsb_char(out, ',');
        jsb_kv_start(out, "children");
        jsb_arr_open(out);
        ComPtr<IUIAutomationElement> child;
        if (GetTickCount64() >= deadline_tick) {
            truncated = true;
        } else {
            a.walker->GetFirstChildElement(el, child.put());
            if (child && depth >= max_depth) truncated = true;
        }
        bool first = true;
        while (child && depth < max_depth) {
            if (count >= max_nodes || GetTickCount64() >= deadline_tick) {
                truncated = true;
                break;
            }
            if (!first) jsb_char(out, ',');
            first = false;
            write(child.get(), depth + 1);
            ComPtr<IUIAutomationElement> next;
            a.walker->GetNextSiblingElement(child.get(), next.put());
            child.reset(next.get());
            next.p = nullptr;
        }
        jsb_arr_close(out);
        jsb_obj_close(out);
    }
};

bool op_tree(Automation &a, const JsonValue *params, Jsb *result, std::string &err) {
    bool has_hwnd = false;
    long long hwnd = 0;
    if (!parse_optional_hwnd(params, has_hwnd, hwnd, err)) return false;
    const char *wtitle = params ? json_as_str(json_get(params, "windowTitle")) : nullptr;
    std::wstring wt = wtitle ? utf8_to_wide(wtitle) : std::wstring();
    if (wt.size() > kMaxBstrMatchChars) {
        err = "windowTitle exceeds maximum length (4096 chars)";
        return false;
    }
    ComPtr<IUIAutomationElement> root;
    if (!resolve_root(a, has_hwnd, hwnd, wt, root, err))
        return false;
    int max_depth = clamp_int(params, "maxDepth", 6, 0, 12);
    int max_nodes = clamp_int(params, "maxNodes", 500, 1, 2000);
    /* Stream into a temp buffer so count/truncated are known for the
       envelope; tree JSON itself is written once. */
    Jsb tree;
    jsb_init(&tree);
    TreeWriter tw{a, &tree, max_depth, max_nodes, GetTickCount64() + kTreeDeadlineMs};
    tw.write(root.get(), 0);
    jsb_obj_open(result);
    jsb_kv_start(result, "root");
    jsb_puts(result, tree.buf ? tree.buf : "null");
    kv_int(result, "nodeCount", tw.count);
    kv_bool(result, "truncated", tw.truncated);
    jsb_obj_close(result);
    jsb_free(&tree);
    return true;
}

bool op_find(Automation &a, const JsonValue *params, Jsb *result, std::string &err) {
    Selector sel;
    if (!parse_selector(params, sel, err)) return false;
    int max_results = clamp_int(params, "maxResults", 20, 1, 100);
    ComPtr<IUIAutomationElement> root;
    if (!resolve_root(a, sel.has_hwnd, sel.hwnd, sel.window_title, root, err)) return false;
    Search search{a, sel, max_results, GetTickCount64() + kSearchDeadlineMs};
    search.walk(root.get(), 0);
    jsb_obj_open(result);
    jsb_kv_start(result, "matches");
    jsb_arr_open(result);
    bool first = true;
    for (auto &m : search.matches) {
        if (!first) jsb_char(result, ',');
        first = false;
        write_element_summary(result, m.get());
    }
    jsb_arr_close(result);
    kv_int(result, "total", search.total);
    kv_bool(result, "truncated", search.truncated || search.total > (int)search.matches.size());
    jsb_obj_close(result);
    return true;
}

bool op_invoke(Automation &a, const JsonValue *params, Jsb *result, std::string &err) {
    Selector sel;
    if (!parse_selector(params, sel, err)) return false;
    bool allow_offscreen = parse_optional_bool(params, "allowOffscreen", false);
    ComPtr<IUIAutomationElement> el;
    if (!find_one(a, sel, el, err)) return false;
    if (!verify_action_target(el.get(), sel, allow_offscreen, err)) return false;
    const char *method = nullptr;
    HRESULT hr = E_FAIL;
    {
        ComPtr<IUIAutomationInvokePattern> pat;
        if (SUCCEEDED(el->GetCurrentPatternAs(UIA_InvokePatternId,
                IID_IUIAutomationInvokePattern, (void **)pat.put())) && pat) {
            hr = pat->Invoke();
            method = "invoke";
        }
    }
    if (!method) {
        ComPtr<IUIAutomationTogglePattern> pat;
        if (SUCCEEDED(el->GetCurrentPatternAs(UIA_TogglePatternId,
                IID_IUIAutomationTogglePattern, (void **)pat.put())) && pat) {
            hr = pat->Toggle();
            method = "toggle";
        }
    }
    if (!method) {
        ComPtr<IUIAutomationSelectionItemPattern> pat;
        if (SUCCEEDED(el->GetCurrentPatternAs(UIA_SelectionItemPatternId,
                IID_IUIAutomationSelectionItemPattern, (void **)pat.put())) && pat) {
            hr = pat->Select();
            method = "select";
        }
    }
    if (!method) {
        ComPtr<IUIAutomationExpandCollapsePattern> pat;
        if (SUCCEEDED(el->GetCurrentPatternAs(UIA_ExpandCollapsePatternId,
                IID_IUIAutomationExpandCollapsePattern, (void **)pat.put())) && pat) {
            ExpandCollapseState state = ExpandCollapseState_Collapsed;
            pat->get_CurrentExpandCollapseState(&state);
            hr = (state == ExpandCollapseState_Expanded) ? pat->Collapse() : pat->Expand();
            method = "expand-collapse";
        }
    }
    if (!method) {
        std::string avail;
        for (const char *p : element_patterns(el.get())) {
            if (!avail.empty()) avail += ",";
            avail += p;
        }
        err = "element has no invoke/toggle/select/expand-collapse pattern; available patterns: " +
              (avail.empty() ? std::string("none") : avail);
        return false;
    }
    if (FAILED(hr)) {
        char buf[128];
        snprintf(buf, sizeof(buf), "invoke via %s failed (hr=0x%08lx)", method,
                 (unsigned long)hr);
        err = buf;
        return false;
    }
    jsb_obj_open(result);
    jsb_kv_start(result, "ok");
    jsb_puts(result, "true");
    kv_str(result, "method", method);
    jsb_char(result, ',');
    jsb_kv_start(result, "element");
    write_element_summary(result, el.get());
    jsb_obj_close(result);
    return true;
}

bool op_set_value(Automation &a, const JsonValue *params, Jsb *result, std::string &err) {
    Selector sel;
    if (!parse_selector(params, sel, err)) return false;
    const char *value = params ? json_as_str(json_get(params, "value")) : nullptr;
    if (!value) {
        err = "value is required";
        return false;
    }
    bool allow_offscreen = parse_optional_bool(params, "allowOffscreen", false);
    ComPtr<IUIAutomationElement> el;
    if (!find_one(a, sel, el, err)) return false;
    if (!verify_action_target(el.get(), sel, allow_offscreen, err)) return false;
    ComPtr<IUIAutomationValuePattern> pat;
    if (FAILED(el->GetCurrentPatternAs(UIA_ValuePatternId,
            IID_IUIAutomationValuePattern, (void **)pat.put())) || !pat) {
        err = "element has no value pattern";
        return false;
    }
    BOOL read_only = FALSE;
    pat->get_CurrentIsReadOnly(&read_only);
    if (read_only) {
        err = "element value is read-only";
        return false;
    }
    std::wstring wide_value = utf8_to_wide(value);
    BSTR bval = SysAllocStringLen(wide_value.c_str(), (UINT)wide_value.size());
    if (!bval) {
        err = "out of memory allocating value";
        return false;
    }
    HRESULT hr = pat->SetValue(bval);
    SysFreeString(bval);
    if (FAILED(hr)) {
        char buf[128];
        snprintf(buf, sizeof(buf), "set-value failed (hr=0x%08lx)", (unsigned long)hr);
        err = buf;
        return false;
    }
    BOOL is_password = FALSE;
    el->get_CurrentIsPassword(&is_password);
    bool verified = false;
    if (!is_password) {
        BSTR cur = nullptr;
        if (SUCCEEDED(pat->get_CurrentValue(&cur)) && cur) {
            size_t clen = SysStringLen(cur);
            verified = (clen == wide_value.size() &&
                        (clen == 0 || wmemcmp(cur, wide_value.c_str(), clen) == 0));
            SysFreeString(cur);
        }
    }
    jsb_obj_open(result);
    jsb_kv_start(result, "ok");
    jsb_puts(result, "true");
    kv_bool(result, "verified", verified);
    jsb_char(result, ',');
    jsb_kv_start(result, "element");
    write_element_summary(result, el.get());
    jsb_obj_close(result);
    return true;
}

bool op_focus(Automation &a, const JsonValue *params, Jsb *result, std::string &err) {
    Selector sel;
    if (!parse_selector(params, sel, err)) return false;
    bool allow_offscreen = parse_optional_bool(params, "allowOffscreen", false);
    ComPtr<IUIAutomationElement> el;
    if (!find_one(a, sel, el, err)) return false;
    if (!verify_action_target(el.get(), sel, allow_offscreen, err)) return false;
    HRESULT hr = el->SetFocus();
    if (FAILED(hr)) {
        char buf[128];
        snprintf(buf, sizeof(buf), "focus failed (hr=0x%08lx)", (unsigned long)hr);
        err = buf;
        return false;
    }
    jsb_obj_open(result);
    jsb_kv_start(result, "ok");
    jsb_puts(result, "true");
    jsb_char(result, ',');
    jsb_kv_start(result, "element");
    write_element_summary(result, el.get());
    jsb_obj_close(result);
    return true;
}

void write_id(Jsb *out, const JsonValue *idv) {
    double d = 0;
    if (idv && json_as_num(idv, &d) == 0) {
        jsb_double(out, d);
        return;
    }
    const char *s = idv ? json_as_str(idv) : nullptr;
    if (s) jsb_str(out, s);
    else jsb_puts(out, "null");
}

} // namespace

extern "C" int uia_handle_frame(const char *buf, size_t len, Jsb *out) {
    JsonValue *j = nullptr;
    Jsb result;
    jsb_init(&result);
    const JsonValue *idv = nullptr;
    try {
        const char *parse_err = nullptr;
        j = json_parse(buf, len, &parse_err);
        if (!j) {
            rpc_respond_error(out, nullptr, -32700, parse_err ? parse_err : "parse error");
            jsb_free(&result);
            return 0;
        }
        idv = json_get(j, "id");
        const char *method = json_as_str(json_get(j, "method"));
        const JsonValue *params = json_get(j, "params");
        if (!method) {
            rpc_respond_error(out, idv, -32600, "invalid request");
            jsb_free(&result);
            json_free(j);
            return 0;
        }
        Automation automation;
        std::string err;
        bool ok = false;
        if (!automation.init()) {
            err = automation.error;
        } else if (strcmp(method, "uia-tree") == 0) {
            ok = op_tree(automation, params, &result, err);
        } else if (strcmp(method, "uia-find") == 0) {
            ok = op_find(automation, params, &result, err);
        } else if (strcmp(method, "uia-invoke") == 0) {
            ok = op_invoke(automation, params, &result, err);
        } else if (strcmp(method, "uia-set-value") == 0) {
            ok = op_set_value(automation, params, &result, err);
        } else if (strcmp(method, "uia-focus") == 0) {
            ok = op_focus(automation, params, &result, err);
        } else {
            err = "method not found";
        }
        if (!ok) {
            rpc_respond_error(out, idv, -32000, err.empty() ? "uia handler failed" : err.c_str());
        } else {
            jsb_obj_open(out);
            jsb_kv_start(out, "jsonrpc");
            jsb_str(out, "2.0");
            jsb_char(out, ',');
            jsb_kv_start(out, "id");
            write_id(out, idv);
            jsb_char(out, ',');
            jsb_kv_start(out, "result");
            jsb_puts(out, result.buf ? result.buf : "null");
            jsb_obj_close(out);
        }
    } catch (const std::bad_alloc &) {
        rpc_respond_error(out, idv, -32000, "uia out of memory");
    } catch (const std::exception &e) {
        rpc_respond_error(out, idv, -32000, e.what() ? e.what() : "uia exception");
    } catch (...) {
        rpc_respond_error(out, idv, -32000, "uia internal exception");
    }
    jsb_free(&result);
    if (j) json_free(j);
    return 0;
}
