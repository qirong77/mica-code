// helper — macOS 桌面操作原生助手（元素树 + CGEvent 键鼠）
//
// 两条能力面：
//   1. AX（AXUIElement）：元素树、按名字 AXPress、读写控件值、网页文本、等元素出现
//      —— 比 AppleScript 的 `entire contents` 快两个数量级，且 AXPress 是后台投递
//   2. 输入（CGEvent）：鼠标移动/点击/拖拽/滚轮、键盘 typing / 单键 / 组合键
//      —— 自己在进程内合成事件，不需要任何 npm 原生模块
//
// 编译（首次使用时由 scripts/desktop.mjs 自动执行）：
//   clang -O2 -framework ApplicationServices -framework CoreGraphics -framework Foundation \
//         src/helper.m -o bin/helper
//
// 输出恒为 JSON；失败时输出 {"error": "..."} 并以非零码退出。
// 诊断信息（例如元素树被截断）走 stderr。

#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <libproc.h>
#include <setjmp.h>
#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAXNODES 5000
#define SBUF 256
#define LBUF 512

// 常驻模式（helper serve）下每条命令的输出都要被捕获成一条响应，不能直接写到 stdout：
// 用 gOut 指向内存流，CLI 模式下保持 stdout。printf 统一走这个宏。
static FILE *gOut = NULL;
#define printf(...) fprintf(gOut ? gOut : stdout, __VA_ARGS__)

// 命令实现里个别位置用 exit() 表示终止（例如 appElement 找不到 app）。
// 常驻模式下 exit() 会杀掉整个 helper 进程，改成 longjmp 回到 serve 循环，
// 把错误当作当前命令的失败返回，下一条命令照常运行。
static jmp_buf gServeRecover;
static int gServeActive = 0;
static void dieNow(int code) {
    if (gServeActive) longjmp(gServeRecover, code ? code : 1);
    exit(code);
}

// MARK: - 输出工具

static void jsonEscape(const char *in, char *out, size_t outsz) {
    size_t j = 0;
    if (!in) { out[0] = 0; return; }
    for (size_t i = 0; in[i] && j + 8 < outsz; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '"' || c == '\\') { out[j++] = '\\'; out[j++] = (char)c; }
        else if (c == '\n') { out[j++] = '\\'; out[j++] = 'n'; }
        else if (c == '\r') { out[j++] = '\\'; out[j++] = 'r'; }
        else if (c == '\t') { out[j++] = '\\'; out[j++] = 't'; }
        else if (c < 0x20) { j += (size_t)snprintf(out + j, outsz - j, "\\u%04x", c); }
        else out[j++] = (char)c;
    }
    out[j] = 0;
}

// 错误也走 JSON：调用方（desktop.mjs / 脚本）只解析一种输出形态
static int failJson(const char *fmt, ...) {
    char buf[1024];
    char esc[2100];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    jsonEscape(buf, esc, sizeof(esc));
    printf("{\"error\":\"%s\"}\n", esc);
    return 1;
}

// 带特定退出码的失败（7 = USER_ACTIVE，8 = SESSION_LOCKED）。错误文本仍走同一份 JSON。
static int failWithCode(int code, const char *fmt, ...) {
    char buf[1024];
    char esc[2100];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    jsonEscape(buf, esc, sizeof(esc));
    printf("{\"error\":\"%s\"}\n", esc);
    return code;
}

// 把 CF 值转成 UTF-8 C 字符串
static const char *cstr(CFTypeRef v, char *buf, size_t sz) {
    buf[0] = 0;
    if (!v) return buf;
    CFTypeID t = CFGetTypeID(v);
    if (t == CFStringGetTypeID()) {
        CFStringGetCString((CFStringRef)v, buf, (CFIndex)sz, kCFStringEncodingUTF8);
    } else if (t == CFNumberGetTypeID()) {
        double d = 0;
        CFNumberGetValue((CFNumberRef)v, kCFNumberDoubleType, &d);
        snprintf(buf, sz, "%g", d);
    } else if (t == CFBooleanGetTypeID()) {
        snprintf(buf, sz, "%s", CFBooleanGetValue((CFBooleanRef)v) ? "true" : "false");
    }
    return buf;
}

static CFTypeRef copyAttr(AXUIElementRef el, CFStringRef name) {
    CFTypeRef v = NULL;
    if (AXUIElementCopyAttributeValue(el, name, &v) != kAXErrorSuccess) return NULL;
    return v;
}

static void lowerInPlace(char *s) {
    for (size_t i = 0; s[i]; i++) s[i] = (char)tolower((unsigned char)s[i]);
}

static void lowerInto(const char *in, char *out, size_t sz) {
    size_t i;
    for (i = 0; in && in[i] && i < sz - 1; i++) out[i] = (char)tolower((unsigned char)in[i]);
    out[i] = 0;
}

// MARK: - 节点

typedef struct {
    uintptr_t el;
    char role[SBUF];
    char title[LBUF];
    char value[LBUF];
    char desc[LBUF];
    double x, y, w, h;
    int hasFrame;
    int depth;
    int pressable;
    int focused;
    int settable;
    int disabled;
    int score;
    char actions[256];
} Node;

static Node gNodes[MAXNODES];
static int gCount = 0;
// 真实页面（维基百科 / GitHub）实测都会超过 14 层，默认放到 24。
// 注意：find / press / webtext 走流式遍历（gScanDepth），不受这两个上限影响。
static int gMaxDepth = 24;
static int gTruncated = 0;
static int gLimit = MAXNODES;
// 菜单栏不在 kAXWindows 里，要单独遍历；默认 find/press 带上（由调用方 wantMenus 决定），
// tree 不带（避免刷屏）。
static int gMenus = -1; // -1 = 按命令自动
// wait-el 默认超时
static int gTimeoutMs = 5000;

static void makeNode(AXUIElementRef el, int depth, Node *n) {
    memset(n, 0, sizeof(Node));
    // 必须 retain：父级 children 数组在 collect 里会被 release，
    // 存裸指针会在后续 press/setval 时变成悬空引用（曾导致 SIGTRAP 崩溃）
    n->el = (uintptr_t)CFRetain(el);
    n->depth = depth;

    CFTypeRef v;
    if ((v = copyAttr(el, kAXRoleAttribute))) { cstr(v, n->role, SBUF); CFRelease(v); }
    if ((v = copyAttr(el, kAXTitleAttribute))) { cstr(v, n->title, LBUF); CFRelease(v); }
    if ((v = copyAttr(el, kAXValueAttribute))) { cstr(v, n->value, LBUF); CFRelease(v); }
    if ((v = copyAttr(el, kAXDescriptionAttribute))) { cstr(v, n->desc, LBUF); CFRelease(v); }

    CFArrayRef actions = NULL;
    if (AXUIElementCopyActionNames(el, &actions) == kAXErrorSuccess && actions) {
        for (CFIndex i = 0; i < CFArrayGetCount(actions); i++) {
            CFStringRef a = (CFStringRef)CFArrayGetValueAtIndex(actions, i);
            if (a) {
                char ab[64];
                if (CFStringGetCString(a, ab, sizeof(ab), kCFStringEncodingUTF8)) {
                    if (n->actions[0]) {
                        strncat(n->actions, ",", sizeof(n->actions) - strlen(n->actions) - 1);
                    }
                    strncat(n->actions, ab, sizeof(n->actions) - strlen(n->actions) - 1);
                }
            }
            if (a && CFStringCompare(a, kAXPressAction, 0) == kCFCompareEqualTo) {
                n->pressable = 1;
            }
        }
        CFRelease(actions);
    }

    // 焦点 / 可写状态：AXPress 与 setval 的成败都取决于它们，诊断时需要看到
    CFTypeRef fv = copyAttr(el, kAXFocusedAttribute);
    if (fv) {
        if (CFGetTypeID(fv) == CFBooleanGetTypeID()) {
            n->focused = CFBooleanGetValue((CFBooleanRef)fv) ? 1 : 0;
        }
        CFRelease(fv);
    }
    Boolean settable = 0;
    if (AXUIElementIsAttributeSettable(el, kAXValueAttribute, &settable) == kAXErrorSuccess) {
        n->settable = settable ? 1 : 0;
    }
    CFTypeRef en = copyAttr(el, kAXEnabledAttribute);
    if (en) {
        if (CFGetTypeID(en) == CFBooleanGetTypeID() && !CFBooleanGetValue((CFBooleanRef)en)) {
            n->disabled = 1;
        }
        CFRelease(en);
    }

    AXValueRef pos = (AXValueRef)copyAttr(el, kAXPositionAttribute);
    AXValueRef size = (AXValueRef)copyAttr(el, kAXSizeAttribute);
    if (pos && CFGetTypeID(pos) == AXValueGetTypeID() &&
        size && CFGetTypeID(size) == AXValueGetTypeID()) {
        CGPoint p;
        CGSize s;
        if (AXValueGetValue(pos, kAXValueCGPointType, &p) &&
            AXValueGetValue(size, kAXValueCGSizeType, &s)) {
            n->x = p.x; n->y = p.y; n->w = s.width; n->h = s.height;
            n->hasFrame = 1;
        }
    }
    if (pos) CFRelease(pos);
    if (size) CFRelease(size);
}

static void collect(AXUIElementRef el, int depth) {
    if (gCount >= gLimit || depth > gMaxDepth) { gTruncated = 1; return; }
    makeNode(el, depth, &gNodes[gCount]);
    gCount++;

    CFTypeRef v = copyAttr(el, kAXChildrenAttribute);
    if (!v) return;
    if (CFGetTypeID(v) != CFArrayGetTypeID()) { CFRelease(v); return; }
    CFArrayRef arr = (CFArrayRef)v;
    for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
        if (gCount >= gLimit) { gTruncated = 1; break; }
        AXUIElementRef c = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        if (c) collect(c, depth + 1);
    }
    CFRelease(v);
}

// MARK: - 流式遍历（真实页面必需）
//
// 「先把整棵树存进数组再匹配」在真实网页上会截断：维基百科长条目超过 5000 节点，
// 正文后半段整个丢失（实测 macOS 条目读到 2014 年的 10.10 就没了）；
// 深度上限 14 也会被真实页面撞到。
// 所以查找 / 点击 / 读网页文本改成 **流式遍历**：不保留整棵树，遍历时直接判定或输出，
// 于是节点数不再有上限，深度也放大。`els`（整树导出）仍保留上限，因为它的用途是给人看。
typedef void (*NodeVisitor)(Node *n, void *ctx);

static int gScanDepth = 40;   // 流式遍历的最大深度
static int gVisits = 0;       // 本次实际访问的节点数（用于报告）

static void walk(AXUIElementRef el, int depth, NodeVisitor visit, void *ctx) {
    if (!el || depth > gScanDepth) return;
    Node n;
    makeNode(el, depth, &n);
    gVisits++;
    visit(&n, ctx);
    // 流式：不保留，立刻释放（makeNode 里 retain 过）
    CFRelease((CFTypeRef)n.el);

    CFTypeRef v = copyAttr(el, kAXChildrenAttribute);
    if (!v) return;
    if (CFGetTypeID(v) != CFArrayGetTypeID()) { CFRelease(v); return; }
    CFArrayRef arr = (CFArrayRef)v;
    for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
        walk((AXUIElementRef)CFArrayGetValueAtIndex(arr, i), depth + 1, visit, ctx);
    }
    CFRelease(v);
}

static void walkRoots(AXUIElementRef app, int wantMenus, NodeVisitor visit, void *ctx) {
    CFTypeRef v = copyAttr(app, kAXWindowsAttribute);
    int done = 0;
    if (v && CFGetTypeID(v) == CFArrayGetTypeID()) {
        CFArrayRef arr = (CFArrayRef)v;
        if (CFArrayGetCount(arr) > 0) {
            for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
                walk((AXUIElementRef)CFArrayGetValueAtIndex(arr, i), 0, visit, ctx);
            }
            done = 1;
        }
    }
    if (v) CFRelease(v);
    if (!done) walk(app, 0, visit, ctx);

    int menus = (gMenus == -1) ? wantMenus : gMenus;
    if (menus) {
        CFTypeRef mb = copyAttr(app, kAXMenuBarAttribute);
        if (mb) {
            walk((AXUIElementRef)mb, 0, visit, ctx);
            CFRelease(mb);
        }
    }
}

static int isMatch(const Node *n, const char *q) {
    char ql[SBUF], buf[LBUF];
    size_t i;
    for (i = 0; q[i] && i < SBUF - 1; i++) ql[i] = (char)tolower((unsigned char)q[i]);
    ql[i] = 0;

    char tmp[LBUF];
    snprintf(tmp, LBUF, "%s", n->title);
    for (i = 0; tmp[i]; i++) tmp[i] = (char)tolower((unsigned char)tmp[i]);
    if (strcmp(tmp, ql) == 0) return 1;
    if (tmp[0] && strstr(tmp, ql)) return 1;

    snprintf(tmp, LBUF, "%s", n->value);
    for (i = 0; tmp[i]; i++) tmp[i] = (char)tolower((unsigned char)tmp[i]);
    if (tmp[0] && strstr(tmp, ql)) return 1;

    snprintf(tmp, LBUF, "%s", n->desc);
    for (i = 0; tmp[i]; i++) tmp[i] = (char)tolower((unsigned char)tmp[i]);
    if (tmp[0] && strstr(tmp, ql)) return 1;

    snprintf(tmp, SBUF, "%s", n->role);
    for (i = 0; tmp[i]; i++) tmp[i] = (char)tolower((unsigned char)tmp[i]);
    if (strstr(tmp, ql)) return 1;

    (void)buf;
    return 0;
}

static int scoreOf(const Node *n, const char *q) {
    char ql[SBUF], tmp[LBUF], tmpv[LBUF], tmpd[LBUF];
    size_t i;
    for (i = 0; q[i] && i < SBUF - 1; i++) ql[i] = (char)tolower((unsigned char)q[i]);
    ql[i] = 0;
    snprintf(tmp, LBUF, "%s", n->title);
    lowerInPlace(tmp);
    snprintf(tmpv, LBUF, "%s", n->value);
    lowerInPlace(tmpv);
    snprintf(tmpd, LBUF, "%s", n->desc);
    lowerInPlace(tmpd);

    int s = 0;
    if (strcmp(tmp, ql) == 0) s += 1000;           // 标题完全相等
    else if (tmp[0] && strstr(tmp, ql)) s += 500;  // 标题包含
    // 很多 App（计算器、部分原生控件）把标签放在 description 而不是 title
    if (strcmp(tmpd, ql) == 0) s += 800;
    else if (tmpd[0] && strstr(tmpd, ql)) s += 400;
    if (strcmp(tmpv, ql) == 0) s += 600;
    else if (tmpv[0] && strstr(tmpv, ql)) s += 300;
    if (n->pressable) s += 200;
    if (n->hasFrame && n->w > 0 && n->h > 0) {
        double area = n->w * n->h;
        if (area > 200000) area = 200000;
        s += 200 - (int)(area / 1000); // 面积越小越具体
    } else {
        // 没有可见尺寸的多半是菜单项 / 屏幕外元素，不能当作"小而具体"的正例
        s -= 250;
    }
    // 菜单项默认降权：否则"按名字点按钮"会静默点到同名菜单项（例如计算器的 "1"）
    if (strstr(n->role, "MenuItem") || strcmp(n->role, "AXMenuBarItem") == 0) s -= 600;
    return s;
}

// MARK: - 目标解析

// 0=不匹配 1=包含 2=完全相等
static int nameRank(const char *cand, const char *specLower) {
    if (!cand || !cand[0]) return 0;
    char cl[SBUF];
    lowerInto(cand, cl, SBUF);
    if (strcmp(cl, specLower) == 0) return 2;
    if (strstr(cl, specLower)) return 1;
    return 0;
}

// 取可执行文件名与 .app 包名（app 名是本地化的，英文名只能靠这两个兜底）
static void pidExeNames(pid_t pid, char *base, size_t bsz, char *bundle, size_t usize) {
    base[0] = 0;
    bundle[0] = 0;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid, path, sizeof(path)) <= 0) return;
    char *slash = strrchr(path, '/');
    snprintf(base, bsz, "%s", slash ? slash + 1 : path);
    char *app = strstr(path, ".app/");
    if (app) {
        char *start = app;
        while (start > path && *(start - 1) != '/') start--;
        size_t len = (size_t)(app - start);
        if (len >= usize) len = usize - 1;
        memcpy(bundle, start, len);
        bundle[len] = 0;
    }
}

// 按进程列表兜底解析：app 可能一个可见窗口都没有（例如 Finder 关掉了所有窗口），
// 这时只看"有窗口的 app"会找不到它。
static pid_t resolveByProcesses(const char *specLower) {
    int bytes = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
    if (bytes <= 0) return 0;
    pid_t *pids = (pid_t *)malloc((size_t)bytes);
    if (!pids) return 0;
    int n = proc_listpids(PROC_ALL_PIDS, 0, pids, bytes);
    int count = n > 0 ? n / (int)sizeof(pid_t) : 0;

    pid_t best = 0;
    int bestRank = 0;
    for (int i = 0; i < count; i++) {
        pid_t p = pids[i];
        if (p <= 1) continue;
        char name[256];
        name[0] = 0;
        proc_name(p, name, sizeof(name));
        char exe[SBUF], bundle[SBUF];
        pidExeNames(p, exe, SBUF, bundle, SBUF);

        int r = nameRank(name, specLower) * 2;
        int re = nameRank(exe, specLower);
        if (re > 0 && r == 0) r = re;
        int rb = nameRank(bundle, specLower);
        if (rb > 0 && r == 0) r = rb;

        if (r > bestRank) { bestRank = r; best = p; }
        if (bestRank >= 4) break; // 完全匹配
    }
    free(pids);
    return best;
}

static pid_t resolvePid(const char *spec) {
    char *end = NULL;
    long n = strtol(spec, &end, 10);
    if (end && *end == 0 && n > 1 && kill((pid_t)n, 0) == 0) return (pid_t)n;

    char sl[SBUF];
    lowerInto(spec, sl, SBUF);

    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (!wins) return 0;

    pid_t bestPid = 0;
    int bestRank = 0;
    pid_t seen[256];
    int nseen = 0;

    for (CFIndex k = 0; k < CFArrayGetCount(wins); k++) {
        CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, k);
        CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
        int lv = 0;
        if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
        if (lv != 0) continue;
        CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
        CFStringRef owner = (CFStringRef)CFDictionaryGetValue(w, kCGWindowOwnerName);
        if (!pidv) continue;

        int p = 0;
        CFNumberGetValue(pidv, kCFNumberIntType, &p);
        int dup = 0;
        for (int q = 0; q < nseen; q++) if (seen[q] == (pid_t)p) { dup = 1; break; }
        if (dup) continue;
        if (nseen < 256) seen[nseen++] = (pid_t)p;

        char obuf[SBUF];
        obuf[0] = 0;
        if (owner) CFStringGetCString(owner, obuf, SBUF, kCFStringEncodingUTF8);

        char exe[SBUF], bundle[SBUF];
        pidExeNames((pid_t)p, exe, SBUF, bundle, SBUF);

        // 本地化 owner 名优先，可执行名/.app 名兜底
        int r = nameRank(obuf, sl) * 2;
        int re = nameRank(exe, sl);
        if (re > 0 && r == 0) r = re;
        int rb = nameRank(bundle, sl);
        if (rb > 0 && r == 0) r = rb;

        if (r > bestRank) { bestRank = r; bestPid = (pid_t)p; }
        if (bestRank >= 4) break; // owner 完全匹配，最优
    }
    CFRelease(wins);
    // 没有可见窗口的 app（如关闭了所有窗口的 Finder）走进程列表兜底
    if (bestPid == 0) bestPid = resolveByProcesses(sl);
    return bestPid;
}

static AXUIElementRef appElement(const char *spec, int *outPid) {
    pid_t pid = resolvePid(spec);
    if (pid <= 0) {
        failJson("找不到有窗口的 app 或 pid: %s", spec);
        dieNow(1);
    }
    if (outPid) *outPid = pid;
    return AXUIElementCreateApplication(pid);
}

static void collectRoots(AXUIElementRef app, int wantMenus) {
    CFTypeRef v = copyAttr(app, kAXWindowsAttribute);
    int done = 0;
    if (v && CFGetTypeID(v) == CFArrayGetTypeID()) {
        CFArrayRef arr = (CFArrayRef)v;
        if (CFArrayGetCount(arr) > 0) {
            for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
                if (gCount >= gLimit) { gTruncated = 1; break; }
                AXUIElementRef w = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
                if (w) collect(w, 0);
            }
            done = 1;
        }
    }
    if (v) CFRelease(v);
    if (!done) collect(app, 0);

    // 菜单栏独立于窗口：AXPress 菜单项是坐标点击做不到的（下拉菜单点开就会关）
    int menus = (gMenus == -1) ? wantMenus : gMenus;
    if (menus && gCount < gLimit) {
        CFTypeRef mb = copyAttr(app, kAXMenuBarAttribute);
        if (mb) {
            collect((AXUIElementRef)mb, 0);
            CFRelease(mb);
        }
    }
}

// MARK: - AX 命令输出

static void printNodeJSON(const Node *n, int last) {
    char eRole[SBUF * 2], eTitle[LBUF * 2], eValue[LBUF * 2], eDesc[LBUF * 2];
    char eAct[600];
    jsonEscape(n->role, eRole, sizeof(eRole));
    jsonEscape(n->title, eTitle, sizeof(eTitle));
    jsonEscape(n->value, eValue, sizeof(eValue));
    jsonEscape(n->desc, eDesc, sizeof(eDesc));
    jsonEscape(n->actions, eAct, sizeof(eAct));

    printf("{\"role\":\"%s\",\"title\":\"%s\",\"value\":\"%s\",\"desc\":\"%s\",\"depth\":%d,"
           "\"pressable\":%s,\"focused\":%s,\"settable\":%s,\"actions\":\"%s\"",
           eRole, eTitle, eValue, eDesc, n->depth,
           n->pressable ? "true" : "false",
           n->focused ? "true" : "false",
           n->settable ? "true" : "false",
           eAct);
    if (n->hasFrame) {
        printf(",\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f,\"cx\":%.1f,\"cy\":%.1f",
               n->x, n->y, n->w, n->h, n->x + n->w / 2, n->y + n->h / 2);
    }
    printf("}%s", last ? "" : ",");
}

static void cmdApps(void) {
    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    printf("[");
    if (wins) {
        pid_t seen[256];
        int nseen = 0, first = 1;
        for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
            CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
            CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
            int lv = 0;
            if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
            if (lv != 0) continue;
            CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
            CFStringRef owner = (CFStringRef)CFDictionaryGetValue(w, kCGWindowOwnerName);
            if (!pidv || !owner) continue;
            int p = 0;
            CFNumberGetValue(pidv, kCFNumberIntType, &p);
            int dup = 0;
            for (int k = 0; k < nseen; k++) if (seen[k] == (pid_t)p) { dup = 1; break; }
            if (dup || nseen >= 256) continue;
            seen[nseen++] = (pid_t)p;
            char buf[SBUF], esc[SBUF * 2];
            if (!CFStringGetCString(owner, buf, SBUF, kCFStringEncodingUTF8)) continue;
            jsonEscape(buf, esc, sizeof(esc));
            printf("%s{\"pid\":%d,\"name\":\"%s\"}", first ? "" : ",", p, esc);
            first = 0;
        }
        CFRelease(wins);
    }
    printf("]\n");
}

static void cmdFrontmost(void) {
    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (wins) {
        for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
            CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
            CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
            int lv = 0;
            if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
            if (lv != 0) continue;
            CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
            CFStringRef owner = (CFStringRef)CFDictionaryGetValue(w, kCGWindowOwnerName);
            if (!pidv || !owner) continue;
            int p = 0;
            CFNumberGetValue(pidv, kCFNumberIntType, &p);
            char buf[SBUF], esc[SBUF * 2];
            CFStringGetCString(owner, buf, SBUF, kCFStringEncodingUTF8);
            jsonEscape(buf, esc, sizeof(esc));
            printf("{\"pid\":%d,\"name\":\"%s\"}\n", p, esc);
            CFRelease(wins);
            return;
        }
        CFRelease(wins);
    }
    printf("{\"pid\":0,\"name\":\"\"}\n");
}

// MARK: - 显示器（多屏）
//
// 坐标口径：CGEvent 与 AX 都用**全局逻辑点**，所有屏放在一张连续画布上——
// 副屏在主屏左边时那块的 x 是负数，在上方时 y 是负数。所以「屏幕多大」不能只问
// CGMainDisplayID：截图、区域、窗口位置都可能落在这张画布的另一块里。

static uint32_t activeDisplayIds(CGDirectDisplayID *out, uint32_t cap) {
    uint32_t n = 0;
    if (CGGetActiveDisplayList(cap, out, &n) != kCGErrorSuccess) return 0;
    return n;
}

// CGDisplayPixelsWide 在本机实测返回的是点（1512），不是 Retina 像素（3024）；
// 真实像素要从 display mode 取，否则「物理像素」这个数会骗人。
static void displayPixelSize(CGDirectDisplayID id, size_t *pw, size_t *ph) {
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(id);
    if (mode) {
        *pw = CGDisplayModeGetPixelWidth(mode);
        *ph = CGDisplayModeGetPixelHeight(mode);
        CGDisplayModeRelease(mode);
        return;
    }
    *pw = CGDisplayPixelsWide(id);
    *ph = CGDisplayPixelsHigh(id);
}

// 前台窗口 = 窗口列表里第一个 layer 0 的正常窗口（CGWindowList 的顺序就是前后序）。
// 它的 CGWindowID 也一并给出去：winshot 拿它截单个窗口，比按屏幕截更准。
typedef struct {
    int found;
    long windowId;
    int pid;
    CGRect rect;
    char app[SBUF];
    char title[LBUF];
} FrontWindow;

static void readFrontWindow(FrontWindow *fw) {
    memset(fw, 0, sizeof(FrontWindow));
    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (!wins) return;
    for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
        CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
        CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
        int lv = 0;
        if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
        if (lv != 0) continue;
        CFDictionaryRef bd = (CFDictionaryRef)CFDictionaryGetValue(w, kCGWindowBounds);
        CGRect r = CGRectZero;
        if (!bd || !CGRectMakeWithDictionaryRepresentation(bd, &r)) continue;
        // 0 面积的窗口（隐藏的工具窗 / 悬浮条）不能代表「内容在哪块屏」
        if (r.size.width < 2 || r.size.height < 2) continue;

        CFNumberRef num = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowNumber);
        long wid = 0;
        if (num) CFNumberGetValue(num, kCFNumberLongType, &wid);
        CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
        int pid = 0;
        if (pidv) CFNumberGetValue(pidv, kCFNumberIntType, &pid);
        CFStringRef owner = (CFStringRef)CFDictionaryGetValue(w, kCGWindowOwnerName);
        CFStringRef name = (CFStringRef)CFDictionaryGetValue(w, kCGWindowName);
        if (owner) cstr((CFTypeRef)owner, fw->app, SBUF);
        if (name) cstr((CFTypeRef)name, fw->title, LBUF);
        fw->found = 1;
        fw->windowId = wid;
        fw->pid = pid;
        fw->rect = r;
        break;
    }
    CFRelease(wins);
}

static int cmdScreens(void) {
    CGDirectDisplayID ids[16];
    uint32_t n = activeDisplayIds(ids, 16);
    if (n == 0) return failJson("没有可用的显示器");

    CGRect bounds[16];
    CGRect unionRect = CGRectNull;
    for (uint32_t i = 0; i < n; i++) {
        bounds[i] = CGDisplayBounds(ids[i]);
        unionRect = CGRectIsNull(unionRect) ? bounds[i] : CGRectUnion(unionRect, bounds[i]);
    }

    FrontWindow fw;
    readFrontWindow(&fw);
    int frontIndex = -1;
    if (fw.found) {
        CGPoint c = CGPointMake(CGRectGetMidX(fw.rect), CGRectGetMidY(fw.rect));
        for (uint32_t i = 0; i < n; i++) {
            if (CGRectContainsPoint(bounds[i], c)) { frontIndex = (int)i; break; }
        }
    }
    if (frontIndex < 0) {
        for (uint32_t i = 0; i < n; i++) {
            if (CGDisplayIsMain(ids[i])) { frontIndex = (int)i; break; }
        }
    }

    printf("{\"ok\":true,\"count\":%u,\"union\":{\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f},\"displays\":[",
           n, unionRect.origin.x, unionRect.origin.y, unionRect.size.width, unionRect.size.height);
    for (uint32_t i = 0; i < n; i++) {
        size_t pw = 0, ph = 0;
        displayPixelSize(ids[i], &pw, &ph);
        double scale = bounds[i].size.width > 0 ? (double)pw / bounds[i].size.width : 1.0;
        printf("%s{\"index\":%u,\"id\":%u,\"main\":%s,\"front\":%s,"
               "\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f,"
               "\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"scale\":%.2f}",
               i == 0 ? "" : ",", i, (unsigned)ids[i],
               CGDisplayIsMain(ids[i]) ? "true" : "false",
               (int)i == frontIndex ? "true" : "false",
               bounds[i].origin.x, bounds[i].origin.y, bounds[i].size.width, bounds[i].size.height,
               pw, ph, scale);
    }
    printf("],\"frontWindow\":");
    if (fw.found) {
        char appEsc[SBUF * 2], titleEsc[LBUF * 2];
        jsonEscape(fw.app, appEsc, sizeof(appEsc));
        jsonEscape(fw.title, titleEsc, sizeof(titleEsc));
        printf("{\"id\":%ld,\"pid\":%d,\"app\":\"%s\",\"title\":\"%s\","
               "\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f,\"displayIndex\":%d}",
               fw.windowId, fw.pid, appEsc, titleEsc,
               fw.rect.origin.x, fw.rect.origin.y, fw.rect.size.width, fw.rect.size.height,
               frontIndex);
    } else {
        printf("null");
    }
    printf("}\n");
    return 0;
}

// 某个 app 在屏幕上的窗口（layer 0、有面积），带 CGWindowID：winshot 用它按窗口截，
// 不受「窗口在哪块屏、被别的屏挡住」影响。
static int cmdWinList(const char *spec) {
    pid_t pid = resolvePid(spec);
    if (pid <= 0) return failJson("找不到 app: %s", spec);
    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    printf("[");
    int first = 1;
    if (wins) {
        for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
            CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
            CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
            int owner = 0;
            if (!pidv) continue;
            CFNumberGetValue(pidv, kCFNumberIntType, &owner);
            if (owner != (int)pid) continue;
            CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
            int lv = 0;
            if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
            if (lv != 0) continue;
            CFDictionaryRef bd = (CFDictionaryRef)CFDictionaryGetValue(w, kCGWindowBounds);
            CGRect r = CGRectZero;
            if (!bd || !CGRectMakeWithDictionaryRepresentation(bd, &r)) continue;
            if (r.size.width < 2 || r.size.height < 2) continue;

            CFNumberRef num = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowNumber);
            long wid = 0;
            if (num) CFNumberGetValue(num, kCFNumberLongType, &wid);
            char title[LBUF], esc[LBUF * 2];
            title[0] = 0;
            CFStringRef name = (CFStringRef)CFDictionaryGetValue(w, kCGWindowName);
            if (name) cstr((CFTypeRef)name, title, LBUF);
            jsonEscape(title, esc, sizeof(esc));
            printf("%s{\"id\":%ld,\"title\":\"%s\",\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f}",
                   first ? "" : ",", wid, esc, r.origin.x, r.origin.y, r.size.width, r.size.height);
            first = 0;
        }
        CFRelease(wins);
    }
    printf("]\n");
    return 0;
}

static int cmdWindows(const char *spec) {
    pid_t pid = resolvePid(spec);
    if (pid <= 0) return failJson("找不到 app: %s", spec);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    CFTypeRef v = copyAttr(app, kAXWindowsAttribute);
    printf("[");
    if (v && CFGetTypeID(v) == CFArrayGetTypeID()) {
        CFArrayRef arr = (CFArrayRef)v;
        for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
            AXUIElementRef w = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
            char title[LBUF], esc[LBUF * 2], tbuf[SBUF];
            title[0] = 0;
            CFTypeRef tv = copyAttr(w, kAXTitleAttribute);
            if (tv) { cstr(tv, tbuf, SBUF); snprintf(title, LBUF, "%s", tbuf); CFRelease(tv); }
            jsonEscape(title, esc, sizeof(esc));
            printf("%s{\"index\":%ld,\"title\":\"%s\"", i == 0 ? "" : ",", (long)i, esc);
            AXValueRef pos = (AXValueRef)copyAttr(w, kAXPositionAttribute);
            AXValueRef size = (AXValueRef)copyAttr(w, kAXSizeAttribute);
            if (pos && size && CFGetTypeID(pos) == AXValueGetTypeID() &&
                CFGetTypeID(size) == AXValueGetTypeID()) {
                CGPoint p; CGSize s;
                if (AXValueGetValue(pos, kAXValueCGPointType, &p) &&
                    AXValueGetValue(size, kAXValueCGSizeType, &s)) {
                    printf(",\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f", p.x, p.y, s.width, s.height);
                }
            }
            if (pos) CFRelease(pos);
            if (size) CFRelease(size);
            printf("}");
        }
        CFRelease(v);
    }
    printf("]\n");
    CFRelease(app);
    return 0;
}

// MARK: - Web 内容 / 运行时开关 / 等待

// 释放上一轮采集 retain 的元素（wait-el 轮询时避免无限累积）
static void resetNodes(void) {
    for (int i = 0; i < gCount; i++) {
        if (gNodes[i].el) CFRelease((CFTypeRef)gNodes[i].el);
    }
    gCount = 0;
}

// 携带可见文本的 role
static int isTextRole(const char *role) {
    static const char *roles[] = {
        "AXStaticText", "AXHeading", "AXLink", "AXButton", "AXTextField",
        "AXTextArea", "AXCheckBox", "AXRadioButton", "AXComboBox",
        "AXPopUpButton", "AXMenuItem", "AXImage", "AXCell", "AXColumnTitle",
        NULL
    };
    for (int i = 0; roles[i]; i++) {
        if (strcmp(role, roles[i]) == 0) return 1;
    }
    return 0;
}

// 输入类元素的「内容」在 value 上，其余元素的「内容」在 title 上。
// 反了会把 AXHeading 的层级数字（value="1"）当成标题文本。
static int isValueFirstRole(const char *role) {
    return strcmp(role, "AXTextField") == 0 ||
           strcmp(role, "AXTextArea") == 0 ||
           strcmp(role, "AXComboBox") == 0;
}

static const char *nodeText(const Node *n) {
    if (isValueFirstRole(n->role)) {
        if (n->value[0]) return n->value;
        if (n->title[0]) return n->title;
        return n->desc;
    }
    if (n->title[0]) return n->title;
    if (n->value[0]) return n->value;
    return n->desc;
}

static int isBlankText(const char *s) {
    if (!s) return 1;
    for (; *s; s++) {
        if (!isspace((unsigned char)*s)) return 0;
    }
    return 1;
}

// 只输出网页区域（AXWebArea 子树）的文本，按文档顺序。
// 浏览器任务用它拿「页面可读内容」，不必截图 + OCR。
//
// 流式实现：真实网页动辄上万节点，边遍历边输出，不再受节点数上限约束。
typedef struct {
    int webDepth;   // -1 = 当前不在网页区域内
    int first;
    int printed;
    char lastText[LBUF];
    int lastDepth;
} WebCtx;

static void visitWeb(Node *n, void *ctxp) {
    WebCtx *c = (WebCtx *)ctxp;
    if (strcmp(n->role, "AXWebArea") == 0) { c->webDepth = n->depth; return; }
    if (c->webDepth < 0) return;
    // 前序 DFS：深度回落到网页区域那一层即已离开它
    if (n->depth <= c->webDepth) { c->webDepth = -1; return; }
    if (!isTextRole(n->role)) return;

    const char *t = nodeText(n);
    if (!t || !t[0] || isBlankText(t)) return;
    // 容器节点与紧随其后的文本子节点文本相同时只保留一个
    if (strcmp(t, c->lastText) == 0 && n->depth > c->lastDepth) return;

    char er[SBUF * 2], et[LBUF * 2];
    jsonEscape(n->role, er, sizeof(er));
    jsonEscape(t, et, sizeof(et));
    if (!c->first) printf(",");
    c->first = 0;
    c->printed++;
    printf("{\"role\":\"%s\",\"text\":\"%s\"}", er, et);
    snprintf(c->lastText, sizeof(c->lastText), "%s", t);
    c->lastDepth = n->depth;
}

static void cmdWebtext(const char *spec) {
    AXUIElementRef app = appElement(spec, NULL);
    WebCtx c;
    memset(&c, 0, sizeof(c));
    c.webDepth = -1;
    c.first = 1;
    gMenus = 0;  // 菜单栏不是网页内容
    printf("[");
    walkRoots(app, 0, visitWeb, &c);
    printf("]\n");
    CFRelease(app);
}

// 元素树里是否已出现网页区域
static int hasWebArea(AXUIElementRef app) {
    resetNodes();
    collectRoots(app, 0);
    for (int i = 0; i < gCount; i++) {
        if (strcmp(gNodes[i].role, "AXWebArea") == 0) return 1;
    }
    return 0;
}

// 运行时打开 Chromium 系（Chrome / Electron）渲染器可访问性。
// Chrome 默认不把网页内容暴露进 AX 树（只看到浏览器工具栏），必须显式请求。
// 实测：设置私有属性 AXManualAccessibility / AXEnhancedUserInterface 时
// AXUIElementSetAttributeValue 会返回 -25205/-25208（未支持/未实现），
// **但 Chromium 已经因此打开了渲染器可访问性**——所以不能只看返回码，
// 必须重新枚举元素确认 AXWebArea 是否真的出现。
// Safari 本来就暴露网页内容，无需此步。
static void cmdEnableAx(const char *spec) {
    pid_t pid = resolvePid(spec);
    if (pid <= 0) {
        failJson("找不到 app: %s", spec);
        dieNow(1);
    }
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    const char *attrs[] = {"AXManualAccessibility", "AXEnhancedUserInterface", NULL};

    int rounds = 2;
    for (int r = 0; r < rounds; r++) {
        for (int i = 0; i < 2; i++) {
            CFStringRef attrName = CFStringCreateWithCString(
                NULL, attrs[i], kCFStringEncodingUTF8);
            AXUIElementSetAttributeValue(app, attrName, kCFBooleanTrue);
            CFRelease(attrName);
        }
        // 等渲染器爬起（异步），最多约 3s
        for (int w = 0; w < 20; w++) {
            if (hasWebArea(app)) {
                printf("{\"ok\":true,\"pid\":%d,\"web_area\":true}\n", (int)pid);
                CFRelease(app);
                return;
            }
            usleep(150 * 1000);
        }
    }
    // 非浏览器类 app 本来就没有网页区域，这里如实报告而不是报错
    printf("{\"ok\":false,\"pid\":%d,\"web_area\":false}\n", (int)pid);
    CFRelease(app);
}

// MARK: - 流式查找 / 最优匹配

#define MAXMATCH 64
static Node gMatches[MAXMATCH];
static int gMatchCount = 0;

typedef struct {
    const char *q;
    Node best;
    int bestScore;
    int pressBonus;  // 是否偏好可点击元素（press/click 用）
} BestCtx;

// 收集所有匹配项（供 find 输出列表）
static void visitCollect(Node *n, void *ctxp) {
    const char *q = (const char *)ctxp;
    if (gMatchCount >= MAXMATCH) return;
    if (!isMatch(n, q)) return;
    Node *dst = &gMatches[gMatchCount++];
    *dst = *n;
    dst->el = (uintptr_t)CFRetain((CFTypeRef)n->el);  // 流式遍历会释放，这里要自己留一份
    dst->score = scoreOf(n, q);
}

// 只保留得分最高的一个匹配（供 press / setval / wait-el）
static void visitBest(Node *n, void *ctxp) {
    BestCtx *c = (BestCtx *)ctxp;
    if (!isMatch(n, c->q)) return;
    int sc = scoreOf(n, c->q);
    if (c->pressBonus && n->pressable) sc += 300;
    if (sc > c->bestScore) {
        if (c->bestScore > -1000000) CFRelease((CFTypeRef)c->best.el);
        c->best = *n;
        c->best.el = (uintptr_t)CFRetain((CFTypeRef)n->el);
        c->bestScore = sc;
    }
}

static int findBest(const char *spec, const char *query, int pressBonus, Node *out) {
    BestCtx c;
    memset(&c, 0, sizeof(c));
    c.q = query;
    c.bestScore = -1000000;
    c.pressBonus = pressBonus;
    AXUIElementRef app = appElement(spec, NULL);
    walkRoots(app, 0, visitBest, &c);
    CFRelease(app);
    if (c.bestScore <= -1000000) return 0;
    *out = c.best;
    return 1;
}

// MARK: - 元素快照（稳定 @id + 紧凑树 + diff）
//
// 模型操作桌面的首选流程：先 `tree` 拿一份带 @id 的紧凑快照，再按 @id 操作
// （tap / setval / act / click-el / focus-el / read-el），改动后再次 `tree` 只看 diff。
// @id 在 helper 常驻进程里跨快照保持稳定：同一元素在后续快照里保留原 id，新元素拿新
// id，移除的元素 id 作废（再拿来操作会报 STALE_SNAPSHOT）。

#define MAX_SNAPSHOTS 8

typedef struct {
    uintptr_t el;
    int id;
    int depth;
    int parent;
    int flag; // 0 未变 / 1 新增 / 2 变化
    char role[SBUF];
    char label[LBUF];
    char key[LBUF];
    char *text; // malloc：节点展示文本（不含 @id 与缩进）
} SnapNode;

typedef struct {
    int used;
    pid_t pid;
    int windowIndex; // -1 = 全部窗口
    int menus;
    int generation;
    double created;
    SnapNode *nodes;
    int count;
    int truncated;
} Snapshot;

static Snapshot gSnaps[MAX_SNAPSHOTS];
static int gSnapGen = 0;
static int gNextElemId = 1;

static void freeSnapNodes(SnapNode *nodes, int count) {
    if (!nodes) return;
    for (int i = 0; i < count; i++) {
        if (nodes[i].el) CFRelease((CFTypeRef)nodes[i].el);
        free(nodes[i].text);
    }
    free(nodes);
}

static void clearSnap(Snapshot *s) {
    freeSnapNodes(s->nodes, s->count);
    memset(s, 0, sizeof(*s));
}

// 压成一行、限制字节数（UTF-8 安全截断），引号换成单引号避免破坏树行结构。
static void cleanField(const char *in, char *out, size_t outsz, size_t maxBytes) {
    if (!out || outsz == 0) return;
    out[0] = 0;
    if (!in) return;
    size_t limit = maxBytes;
    if (limit > outsz - 1) limit = outsz - 1;
    size_t j = 0;
    for (size_t i = 0; in[i] && j < limit; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '\n' || c == '\r' || c == '\t') {
            if (j + 1 >= limit) break;
            out[j++] = ' ';
            continue;
        }
        if (c < 0x20) continue;
        if (c == '"') {
            if (j + 1 >= limit) break;
            out[j++] = '\'';
            continue;
        }
        int need = c < 0x80 ? 1 : ((c & 0xE0) == 0xC0 ? 2 : ((c & 0xF0) == 0xE0 ? 3 : 4));
        if (j + (size_t)need > limit) break;
        for (int k = 0; k < need && in[i + k]; k++) out[j++] = in[i + k];
        i += (size_t)need - 1;
    }
    while (j > 0 && out[j - 1] == ' ') j--;
    out[j] = 0;
}

static int snapActionableRole(const char *role) {
    static const char *roles[] = {
        "AXButton", "AXLink", "AXMenuItem", "AXCheckBox", "AXRadioButton",
        "AXPopUpButton", "AXComboBox", "AXTab", "AXDisclosureTriangle",
        "AXMenuBarItem", "AXMenuButton", "AXToolbarButton", "AXSwitch",
        "AXIncrementor", "AXSlider", NULL
    };
    for (int i = 0; roles[i]; i++) {
        if (strcmp(role, roles[i]) == 0) return 1;
    }
    return 0;
}

static void appendFmt(char *buf, size_t cap, size_t *len, const char *fmt, ...) {
    if (*len >= cap) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf + *len, cap - *len, fmt, ap);
    va_end(ap);
    if (n > 0) {
        *len += (size_t)n;
        if (*len >= cap) *len = cap - 1;
    }
}

static char *renderSnapText(const Node *n, int coords) {
    const char *role = n->role;
    if (strncmp(role, "AX", 2) == 0) role += 2;
    char title[LBUF], desc[LBUF], value[LBUF];
    cleanField(n->title, title, sizeof(title), 90);
    cleanField(n->desc, desc, sizeof(desc), 90);
    cleanField(n->value, value, sizeof(value), 140);

    size_t cap = 512 + strlen(title) + strlen(desc) + strlen(value) + 256;
    char *buf = (char *)malloc(cap);
    if (!buf) return NULL;
    size_t len = 0;
    buf[0] = 0;
    appendFmt(buf, cap, &len, "%s", role);
    const char *label = title[0] ? title : desc;
    if (label[0]) appendFmt(buf, cap, &len, " \"%s\"", label);
    if (title[0] && desc[0] && strcmp(title, desc) != 0) appendFmt(buf, cap, &len, " desc \"%s\"", desc);
    if (value[0] && strcmp(value, label) != 0) appendFmt(buf, cap, &len, " = \"%s\"", value);
    if (n->disabled) appendFmt(buf, cap, &len, " [disabled]");
    if (n->focused) appendFmt(buf, cap, &len, " [focused]");
    if (n->settable) appendFmt(buf, cap, &len, " [editable]");
    if (n->pressable && !snapActionableRole(n->role)) appendFmt(buf, cap, &len, " [press]");
    // 除了默认动作之外的关键动作（菜单、确认、取消、拾取……）列出来，供 act 使用；
    // 滚动/默认 UI 切换这类噪音不展示。
    if (n->actions[0]) {
        char extra[256] = "";
        char tmp[256];
        snprintf(tmp, sizeof(tmp), "%s", n->actions);
        char *save = NULL;
        for (char *part = strtok_r(tmp, ",", &save); part; part = strtok_r(NULL, ",", &save)) {
            if (!part[0] || strcmp(part, "AXPress") == 0 || strcmp(part, "AXOpen") == 0 ||
                strcmp(part, "AXShowDefaultUI") == 0 || strcmp(part, "AXShowAlternateUI") == 0 ||
                strncmp(part, "AXScroll", 8) == 0) {
                continue;
            }
            // 只保留正常的 AX 动作名：个别 app 会返回带换行/说明的自定义动作串，不能原样进树行
            if (strncmp(part, "AX", 2) != 0) continue;
            int valid = 1;
            for (const char *p = part; *p; p++) {
                if (!isalnum((unsigned char)*p) && *p != '_') { valid = 0; break; }
            }
            if (!valid || strlen(part) > 48) continue;
            if (extra[0]) strncat(extra, ",", sizeof(extra) - strlen(extra) - 1);
            strncat(extra, part, sizeof(extra) - strlen(extra) - 1);
        }
        if (extra[0]) {
            char safeExtra[256];
            cleanField(extra, safeExtra, sizeof(safeExtra), 120);
            appendFmt(buf, cap, &len, " {%s}", safeExtra);
        }
    }
    if (coords && n->hasFrame) {
        appendFmt(buf, cap, &len, " @%.0f,%.0f %.0fx%.0f", n->x + n->w / 2, n->y + n->h / 2, n->w, n->h);
    }
    return buf;
}

typedef struct {
    SnapNode *nodes;
    int *firstChild;
    int *lastChild;
    int *nextSibling;
    int count;
    int cap;
    int maxNodes;
    int maxDepth;
    int coords;
    int truncated;
} SnapBuild;

static void snapGrow(SnapBuild *b) {
    if (b->count < b->cap) return;
    int cap = b->cap ? b->cap * 2 : 256;
    b->nodes = (SnapNode *)realloc(b->nodes, sizeof(SnapNode) * (size_t)cap);
    b->firstChild = (int *)realloc(b->firstChild, sizeof(int) * (size_t)cap);
    b->lastChild = (int *)realloc(b->lastChild, sizeof(int) * (size_t)cap);
    b->nextSibling = (int *)realloc(b->nextSibling, sizeof(int) * (size_t)cap);
    b->cap = cap;
}

static int snapAddNode(AXUIElementRef el, int depth, int parent, SnapBuild *b) {
    if (!el) return -1;
    if (depth > b->maxDepth || b->count >= b->maxNodes) {
        b->truncated = 1;
        return -1;
    }
    snapGrow(b);
    int idx = b->count++;
    Node n;
    makeNode(el, depth, &n); // retains el
    SnapNode *sn = &b->nodes[idx];
    memset(sn, 0, sizeof(*sn));
    sn->el = n.el;
    sn->id = 0;
    sn->depth = depth;
    sn->parent = parent;
    sn->flag = 0;
    snprintf(sn->role, sizeof(sn->role), "%s", n.role);
    const char *prim = n.title[0] ? n.title : (n.desc[0] ? n.desc : n.value);
    cleanField(prim, sn->label, sizeof(sn->label), 100);
    snprintf(sn->key, sizeof(sn->key), "%s|%s", n.role, sn->label);
    sn->text = renderSnapText(&n, b->coords);
    b->firstChild[idx] = -1;
    b->lastChild[idx] = -1;
    b->nextSibling[idx] = -1;
    if (parent >= 0) {
        if (b->firstChild[parent] < 0) b->firstChild[parent] = idx;
        else b->nextSibling[b->lastChild[parent]] = idx;
        b->lastChild[parent] = idx;
    }

    CFTypeRef v = copyAttr(el, kAXChildrenAttribute);
    if (v) {
        if (CFGetTypeID(v) == CFArrayGetTypeID()) {
            CFArrayRef arr = (CFArrayRef)v;
            for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
                if (b->count >= b->maxNodes) { b->truncated = 1; break; }
                AXUIElementRef c = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
                if (c) snapAddNode(c, depth + 1, idx, b);
            }
        }
        CFRelease(v);
    }
    return idx;
}

// 返回 AX 窗口总数；-2 表示指定的 --window 索引超出范围。
static int snapBuildApp(pid_t pid, int windowIndex, int menus, int maxNodes, int maxDepth,
                        int coords, SnapBuild *b) {
    memset(b, 0, sizeof(*b));
    b->maxNodes = maxNodes;
    b->maxDepth = maxDepth;
    b->coords = coords;
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    CFTypeRef v = copyAttr(app, kAXWindowsAttribute);
    int windows = 0;
    int added = 0;
    if (v && CFGetTypeID(v) == CFArrayGetTypeID()) {
        CFArrayRef arr = (CFArrayRef)v;
        windows = (int)CFArrayGetCount(arr);
        if (windowIndex >= 0) {
            if (windowIndex >= windows) {
                CFRelease(v);
                CFRelease(app);
                return -2;
            }
            snapAddNode((AXUIElementRef)CFArrayGetValueAtIndex(arr, windowIndex), 0, -1, b);
            added = 1;
        } else {
            for (CFIndex i = 0; i < CFArrayGetCount(arr); i++) {
                snapAddNode((AXUIElementRef)CFArrayGetValueAtIndex(arr, i), 0, -1, b);
                added++;
            }
        }
    }
    if (v) CFRelease(v);
    if (windowIndex >= 0 && !added) {
        CFRelease(app);
        return -2;
    }
    if (windowIndex < 0 && added == 0) snapAddNode(app, 0, -1, b);
    if (menus) {
        CFTypeRef mb = copyAttr(app, kAXMenuBarAttribute);
        if (mb) {
            snapAddNode((AXUIElementRef)mb, 0, -1, b);
            CFRelease(mb);
        }
    }
    CFRelease(app);
    return windows;
}

typedef struct {
    int *ids;
    int count;
    int cap;
} IdList;

static void idListAdd(IdList *l, int id) {
    if (l->count >= l->cap) {
        int cap = l->cap ? l->cap * 2 : 16;
        l->ids = (int *)realloc(l->ids, sizeof(int) * (size_t)cap);
        l->cap = cap;
    }
    l->ids[l->count++] = id;
}

static void snapAssignFreshSubtree(SnapBuild *b, int root) {
    int depth = b->nodes[root].depth;
    for (int i = root; i < b->count; i++) {
        if (i > root && b->nodes[i].depth <= depth) break;
        b->nodes[i].id = gNextElemId++;
        b->nodes[i].flag = 1;
    }
}

static void snapCollectOldChildren(const Snapshot *old, int parent, int **out, int *count) {
    int *ids = NULL;
    int n = 0;
    int cap = 0;
    for (int i = 0; i < old->count; i++) {
        if (old->nodes[i].parent == parent) {
            if (n >= cap) {
                cap = cap ? cap * 2 : 16;
                ids = (int *)realloc(ids, sizeof(int) * (size_t)cap);
            }
            ids[n++] = i;
        }
    }
    *out = ids;
    *count = n;
}

static void snapMatchChildren(const Snapshot *old, SnapBuild *b, int oParent, int nParent,
                              IdList *removed) {
    int *oKids = NULL, oCount = 0;
    snapCollectOldChildren(old, oParent, &oKids, &oCount);
    int *nKids = NULL, nCount = 0;
    if (nParent >= 0) {
        int cap = 0;
        for (int c = b->firstChild[nParent]; c >= 0; c = b->nextSibling[c]) {
            if (nCount >= cap) {
                cap = cap ? cap * 2 : 16;
                nKids = (int *)realloc(nKids, sizeof(int) * (size_t)cap);
            }
            nKids[nCount++] = c;
        }
    } else {
        int cap = 0;
        for (int i = 0; i < b->count; i++) {
            if (b->nodes[i].parent < 0) {
                if (nCount >= cap) {
                    cap = cap ? cap * 2 : 16;
                    nKids = (int *)realloc(nKids, sizeof(int) * (size_t)cap);
                }
                nKids[nCount++] = i;
            }
        }
    }

    if (oCount == 0 && nCount == 0) {
        free(oKids);
        free(nKids);
        return;
    }
    if (oCount == 0) {
        for (int j = 0; j < nCount; j++) snapAssignFreshSubtree(b, nKids[j]);
        free(oKids);
        free(nKids);
        return;
    }
    if (nCount == 0) {
        for (int i = 0; i < oCount; i++) {
            int depth = old->nodes[oKids[i]].depth;
            for (int k = oKids[i]; k < old->count; k++) {
                if (k > oKids[i] && old->nodes[k].depth <= depth) break;
                idListAdd(removed, old->nodes[k].id);
            }
        }
        free(oKids);
        free(nKids);
        return;
    }

    // 兄弟节点序列的 LCS：键相同（角色 + 主标签）视为同一元素，保留旧 id。
    // 节点数有上限（默认 800 / 最大 5000），但极端宽树 O(n*m) 会太大——超过阈值时按位对齐。
    int *pairO = (int *)malloc(sizeof(int) * (size_t)(oCount < nCount ? oCount : nCount));
    int *pairN = (int *)malloc(sizeof(int) * (size_t)(oCount < nCount ? oCount : nCount));
    int pairCount = 0;
    int *matchedOld = (int *)calloc((size_t)oCount, sizeof(int));
    int *matchedNew = (int *)calloc((size_t)nCount, sizeof(int));
    if ((long long)oCount * (long long)nCount > 400000) {
        int i = 0, j = 0;
        while (i < oCount && j < nCount) {
            if (strcmp(old->nodes[oKids[i]].key, b->nodes[nKids[j]].key) == 0) {
                pairO[pairCount] = i;
                pairN[pairCount] = j;
                pairCount++;
                matchedOld[i] = 1;
                matchedNew[j] = 1;
                i++;
                j++;
            } else {
                j++;
            }
        }
    } else {
        int rows = oCount + 1, cols = nCount + 1;
        int *dp = (int *)calloc((size_t)rows * (size_t)cols, sizeof(int));
        for (int i = oCount - 1; i >= 0; i--) {
            for (int j = nCount - 1; j >= 0; j--) {
                if (strcmp(old->nodes[oKids[i]].key, b->nodes[nKids[j]].key) == 0) {
                    dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
                } else {
                    int a = dp[(i + 1) * cols + j];
                    int c = dp[i * cols + (j + 1)];
                    dp[i * cols + j] = a >= c ? a : c;
                }
            }
        }
        int i = 0, j = 0;
        while (i < oCount && j < nCount) {
            if (strcmp(old->nodes[oKids[i]].key, b->nodes[nKids[j]].key) == 0) {
                pairO[pairCount] = i;
                pairN[pairCount] = j;
                pairCount++;
                matchedOld[i] = 1;
                matchedNew[j] = 1;
                i++;
                j++;
            } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
                i++;
            } else {
                j++;
            }
        }
        free(dp);
    }

    for (int k = 0; k < pairCount; k++) {
        int oi = oKids[pairO[k]];
        int ni = nKids[pairN[k]];
        b->nodes[ni].id = old->nodes[oi].id;
        int changed = strcmp(old->nodes[oi].text ? old->nodes[oi].text : "",
                             b->nodes[ni].text ? b->nodes[ni].text : "") != 0;
        b->nodes[ni].flag = changed ? 2 : 0;
        snapMatchChildren(old, b, oi, ni, removed);
    }
    for (int j = 0; j < nCount; j++) {
        if (!matchedNew[j]) snapAssignFreshSubtree(b, nKids[j]);
    }
    for (int i = 0; i < oCount; i++) {
        if (matchedOld[i]) continue;
        int depth = old->nodes[oKids[i]].depth;
        for (int k = oKids[i]; k < old->count; k++) {
            if (k > oKids[i] && old->nodes[k].depth <= depth) break;
            idListAdd(removed, old->nodes[k].id);
        }
    }
    free(pairO);
    free(pairN);
    free(matchedOld);
    free(matchedNew);
    free(oKids);
    free(nKids);
}

static int parseAtId(const char *s) {
    if (!s || s[0] != '@' || !s[1]) return 0;
    long v = 0;
    for (const char *p = s + 1; *p; p++) {
        if (*p < '0' || *p > '9') return 0;
        v = v * 10 + (*p - '0');
        if (v > 2147483647L) return 0;
    }
    return (int)v;
}

static Snapshot *snapSlotForPid(pid_t pid) {
    Snapshot *freeSlot = NULL;
    for (int i = 0; i < MAX_SNAPSHOTS; i++) {
        if (gSnaps[i].used && gSnaps[i].pid == pid) return &gSnaps[i];
        if (!gSnaps[i].used && !freeSlot) freeSlot = &gSnaps[i];
    }
    if (freeSlot) return freeSlot;
    // 满了就淘汰最旧的一份
    int oldest = 0;
    for (int i = 1; i < MAX_SNAPSHOTS; i++) {
        if (gSnaps[i].created < gSnaps[oldest].created) oldest = i;
    }
    return &gSnaps[oldest];
}

static int cmdTreeCompact(const char *spec, int full, int windowIndex, int menus, int coords,
                          int maxNodes, int maxDepth) {
    pid_t pid = resolvePid(spec);
    if (pid <= 0) return failJson("找不到 app: %s", spec);
    if (maxNodes > MAXNODES) maxNodes = MAXNODES;
    if (maxNodes < 1) maxNodes = 1;
    if (maxDepth < 1) maxDepth = 1;

    SnapBuild b;
    int windows = snapBuildApp(pid, windowIndex, menus, maxNodes, maxDepth, coords, &b);
    if (windows == -2) {
        return failJson("窗口索引 %d 超出范围：先运行 windows %s 查看可用窗口索引", windowIndex, spec);
    }

    Snapshot *slot = snapSlotForPid(pid);
    int hasOld = slot && slot->used;
    double now = CFAbsoluteTimeGetCurrent();
    int canDiff = hasOld && !full && !b.truncated && !slot->truncated &&
                  slot->windowIndex == windowIndex && slot->menus == menus &&
                  now - slot->created < 900.0 && slot->count > 0;
    int added = 0, changed = 0, unchanged = 0;
    IdList removed;
    memset(&removed, 0, sizeof(removed));
    if (canDiff) {
        snapMatchChildren(slot, &b, -1, -1, &removed);
        for (int i = 0; i < b.count; i++) {
            if (b.nodes[i].flag == 1) added++;
            else if (b.nodes[i].flag == 2) changed++;
            else unchanged++;
        }
    } else {
        for (int i = 0; i < b.count; i++) {
            b.nodes[i].id = gNextElemId++;
            b.nodes[i].flag = 0;
        }
    }

    int gen = ++gSnapGen;
    int oldGen = (slot && slot->used) ? slot->generation : 0;
    if (canDiff && removed.count == 0 && added == 0 && changed == 0 && unchanged == b.count) {
        printf("[snapshot #%d] %s pid=%d nodes=%d 与 #%d 完全相同（没有变化）\n",
               gen, spec, (int)pid, b.count, oldGen);
    } else if (canDiff) {
        printf("[snapshot #%d] %s pid=%d windows=%d nodes=%d diff vs #%d: +%d ~%d -%d (=%d unchanged)\n",
               gen, spec, (int)pid, windows, b.count, oldGen, added, changed, removed.count, unchanged);
        if (added + changed + removed.count == 0) {
            printf("(没有变化)\n");
        } else {
            int used = 180, shown = 0, skipped = 0;
            for (int i = 0; i < b.count; i++) {
                int flag = b.nodes[i].flag;
                if (flag != 1 && flag != 2) continue;
                int lineLen = 12 + b.nodes[i].depth * 2 +
                              (b.nodes[i].text ? (int)strlen(b.nodes[i].text) : 0);
                if (used + lineLen > 10800) {
                    skipped++;
                    continue;
                }
                for (int d = 0; d < b.nodes[i].depth; d++) printf("  ");
                printf("%s@%d %s\n", flag == 1 ? "+" : "~", b.nodes[i].id,
                       b.nodes[i].text ? b.nodes[i].text : "");
                used += lineLen;
                shown++;
            }
            if (skipped > 0) {
                printf("note: diff 输出超过字符预算，只显示 %d 条变化（另有 %d 条未列出）；"
                       "用 tree %s --full 或 --window N / --limit N 看完整现状。\n",
                       shown, skipped, spec);
            }
            if (removed.count > 0) {
                printf("removed:");
                int shown = removed.count > 40 ? 40 : removed.count;
                for (int i = 0; i < shown; i++) printf(" @%d", removed.ids[i]);
                if (removed.count > shown) printf(" …(+%d)", removed.count - shown);
                printf("\n");
            }
        }
    } else {
        int budget = 10800, used = 160, limit = 0;
        for (int i = 0; i < b.count; i++) {
            int lineLen = 10 + b.nodes[i].depth * 2 +
                          (b.nodes[i].text ? (int)strlen(b.nodes[i].text) : 0);
            if (used + lineLen > budget && i > 0) {
                b.truncated = 1;
                break;
            }
            used += lineLen;
            limit++;
        }
        printf("[snapshot #%d] %s pid=%d windows=%d nodes=%d%s\n",
               gen, spec, (int)pid, windows, b.count,
               b.truncated ? " (truncated)" : " (full)");
        printf("用 @id 操作（tap/setval/act/click-el/focus-el/read-el）；再跑一次 tree 只看变化。\n");
        for (int i = 0; i < limit; i++) {
            for (int d = 0; d < b.nodes[i].depth; d++) printf("  ");
            printf("@%d %s\n", b.nodes[i].id, b.nodes[i].text ? b.nodes[i].text : "");
        }
        if (limit < b.count) {
            printf("note: 输出按字符预算截断（只列出前 %d/%d 个节点）；"
                   "用 --limit N / --depth N 收窄，或 tree --window N 只看一个窗口。\n",
                   limit, b.count);
        }
    }
    if (b.truncated) {
        printf("note: 树被截断（limit=%d, depth=%d）；可用 --limit N / --depth N 调大，或 tree --window N 只看一个窗口。\n",
               maxNodes, maxDepth);
    }

    // 安装新快照（旧的释放）
    clearSnap(slot);
    slot->used = 1;
    slot->pid = pid;
    slot->windowIndex = windowIndex;
    slot->menus = menus;
    slot->generation = gen;
    slot->created = now;
    slot->nodes = b.nodes;
    slot->count = b.count;
    slot->truncated = b.truncated;
    free(b.firstChild);
    free(b.lastChild);
    free(b.nextSibling);
    free(removed.ids);
    return 0;
}

typedef struct {
    AXUIElementRef el; // retained；调用方负责 CFRelease
    char role[SBUF];
    char title[LBUF];
    double cx, cy;
    int hasFrame;
} Target;

// 解析操作目标：`@123` 走最新快照里的稳定 id；其他字符串走原来的按名字匹配。
static int lookupTarget(const char *spec, const char *target, Target *out, char *err, size_t errsz) {
    memset(out, 0, sizeof(*out));
    int atId = parseAtId(target);
    if (atId > 0) {
        pid_t pid = resolvePid(spec);
        if (pid <= 0) {
            snprintf(err, errsz, "找不到 app: %s", spec);
            return 0;
        }
        Snapshot *bestSnap = NULL;
        SnapNode *bestNode = NULL;
        for (int i = 0; i < MAX_SNAPSHOTS; i++) {
            Snapshot *s = &gSnaps[i];
            if (!s->used || s->pid != pid) continue;
            if (bestSnap && s->generation <= bestSnap->generation) continue;
            for (int k = 0; k < s->count; k++) {
                if (s->nodes[k].id == atId) {
                    bestSnap = s;
                    bestNode = &s->nodes[k];
                    break;
                }
            }
        }
        if (!bestNode) {
            snprintf(err, errsz,
                     "STALE_SNAPSHOT: @%d 不在「%s」当前快照里（界面已变化，或来自更早的快照）。"
                     "先重新执行 tree %s 拿最新 @id。",
                     atId, spec, spec);
            return 0;
        }
        AXUIElementRef el = (AXUIElementRef)bestNode->el;
        CFTypeRef rv = copyAttr(el, kAXRoleAttribute);
        if (!rv) {
            snprintf(err, errsz,
                     "STALE_SNAPSHOT: @%d 对应的元素已失效（窗口可能关闭或界面变化）。重新执行 tree %s。",
                     atId, spec);
            return 0;
        }
        CFRelease(rv);
        Node n;
        makeNode(el, bestNode->depth, &n); // retains el
        out->el = (AXUIElementRef)n.el;
        snprintf(out->role, sizeof(out->role), "%s", n.role);
        snprintf(out->title, sizeof(out->title), "%s",
                 n.title[0] ? n.title : (n.desc[0] ? n.desc : n.value));
        out->cx = n.x + n.w / 2;
        out->cy = n.y + n.h / 2;
        out->hasFrame = n.hasFrame;
        return 1;
    }
    Node best;
    if (!findBest(spec, target, 1, &best)) {
        snprintf(err, errsz, "找不到元素: %s（先 tree <app> 拿 @id 更稳，或确认名称）", target);
        return 0;
    }
    out->el = (AXUIElementRef)best.el;
    snprintf(out->role, sizeof(out->role), "%s", best.role);
    snprintf(out->title, sizeof(out->title), "%s",
             best.title[0] ? best.title : (best.desc[0] ? best.desc : best.value));
    out->cx = best.x + best.w / 2;
    out->cy = best.y + best.h / 2;
    out->hasFrame = best.hasFrame;
    return 1;
}

static int cmdAct(const char *spec, const char *target, const char *action) {
    Target t;
    char err[LBUF];
    if (!lookupTarget(spec, target, &t, err, sizeof(err))) return failJson("%s", err);
    CFArrayRef actions = NULL;
    int found = 0;
    char avail[600] = "";
    if (AXUIElementCopyActionNames(t.el, &actions) == kAXErrorSuccess && actions) {
        for (CFIndex i = 0; i < CFArrayGetCount(actions); i++) {
            CFStringRef a = (CFStringRef)CFArrayGetValueAtIndex(actions, i);
            char ab[96];
            if (a && CFStringGetCString(a, ab, sizeof(ab), kCFStringEncodingUTF8)) {
                if (strcmp(ab, action) == 0) found = 1;
                if (avail[0]) strncat(avail, ",", sizeof(avail) - strlen(avail) - 1);
                strncat(avail, ab, sizeof(avail) - strlen(avail) - 1);
            }
        }
        CFRelease(actions);
    }
    if (!found) {
        CFRelease(t.el);
        return failJson("元素不支持动作 \"%s\"；可用动作: %s", action, avail[0] ? avail : "(无)");
    }
    CFStringRef act = CFStringCreateWithCString(NULL, action, kCFStringEncodingUTF8);
    AXError aerr = AXUIElementPerformAction(t.el, act);
    CFRelease(act);
    if (aerr != kAXErrorSuccess) {
        CFRelease(t.el);
        return failJson("动作 %s 失败 code=%d", action, (int)aerr);
    }
    char eRole[SBUF * 2], eTitle[LBUF * 2], eAct[256];
    jsonEscape(t.role, eRole, sizeof(eRole));
    jsonEscape(t.title, eTitle, sizeof(eTitle));
    jsonEscape(action, eAct, sizeof(eAct));
    printf("{\"ok\":true,\"role\":\"%s\",\"title\":\"%s\",\"action\":\"%s\"}\n", eRole, eTitle, eAct);
    CFRelease(t.el);
    return 0;
}

static int cmdReadEl(const char *spec, const char *target) {
    Target t;
    char err[LBUF];
    if (!lookupTarget(spec, target, &t, err, sizeof(err))) return failJson("%s", err);
    char role[SBUF], title[LBUF], value[LBUF];
    CFTypeRef rv = copyAttr(t.el, kAXRoleAttribute);
    if (rv) { cstr(rv, role, sizeof(role)); CFRelease(rv); }
    CFTypeRef tv = copyAttr(t.el, kAXTitleAttribute);
    if (tv) { cstr(tv, title, sizeof(title)); CFRelease(tv); }
    CFTypeRef vv = copyAttr(t.el, kAXValueAttribute);
    if (vv) { cstr(vv, value, sizeof(value)); CFRelease(vv); }
    value[LBUF - 1] = 0;
    char eRole[SBUF * 2], eTitle[LBUF * 2], eValue[LBUF * 2];
    jsonEscape(role, eRole, sizeof(eRole));
    jsonEscape(title, eTitle, sizeof(eTitle));
    jsonEscape(value, eValue, sizeof(eValue));
    printf("{\"ok\":true,\"role\":\"%s\",\"title\":\"%s\",\"value\":\"%s\"}\n", eRole, eTitle, eValue);
    CFRelease(t.el);
    return 0;
}

static int cmdFocusEl(const char *spec, const char *target) {
    Target t;
    char err[LBUF];
    if (!lookupTarget(spec, target, &t, err, sizeof(err))) return failJson("%s", err);
    AXError aerr = AXUIElementSetAttributeValue(t.el, kAXFocusedAttribute, kCFBooleanTrue);
    CFRelease(t.el);
    if (aerr != kAXErrorSuccess) return failJson("设置焦点失败 code=%d", (int)aerr);
    printf("{\"ok\":true}\n");
    return 0;
}

// 轮询等待元素出现：替代固定 sleep，既更快也更稳（异步 UI 的常规做法）
static int cmdWaitEl(const char *spec, const char *query, int timeoutMs) {
    int waited = 0;
    const int step = 150;
    Node best;
    for (;;) {
        if (findBest(spec, query, 1, &best)) {
            char er[SBUF * 2], et[LBUF * 2];
            jsonEscape(best.role, er, sizeof(er));
            jsonEscape(nodeText(&best), et, sizeof(et));
            printf("{\"ok\":true,\"waited_ms\":%d,\"role\":\"%s\",\"text\":\"%s\"}\n",
                   waited, er, et);
            CFRelease((CFTypeRef)best.el);
            return 0;
        }
        if (waited >= timeoutMs) {
            return failJson("等待超时 %dms 未见元素: %s", timeoutMs, query);
        }
        usleep(step * 1000);
        waited += step;
    }
}

// MARK: - 输入（CGEvent）
//
// 键鼠全部用 CGEvent 在进程内合成：不需要 nut-js / 任何原生 npm 模块，
// 只需要「辅助功能」权限（CGEventPost 到 kCGHIDEventTap 会被系统按此权限过滤）。

// 0 = 系统级 HID 事件（会移动真实鼠标 / 进当前前台 app）；
// >0 = 只发给这个 pid 的后台定向事件（不移动指针、不切换前台 app）。
static pid_t gDeliveryPid = 0;
// 一批操作里只在开始前等一次「用户安静」，避免连续步骤每一步都空等 500ms；
// 但批次拖得久了（>4s）会再检查一次，防止用户中途接手时还继续发事件。
static int gGapChecked = 0;
static double gGapCheckedAt = 0;

static int isScreenLocked(void) {
    int locked = 0;
    CFDictionaryRef d = CGSessionCopyCurrentDictionary();
    if (d) {
        CFBooleanRef v = (CFBooleanRef)CFDictionaryGetValue(d, CFSTR("CGSSessionScreenIsLocked"));
        if (v && CFGetTypeID(v) == CFBooleanGetTypeID() && CFBooleanGetValue(v)) locked = 1;
        CFRelease(d);
    }
    return locked;
}

static double secondsSinceAnyInput(void) {
    CFTimeInterval t = CGEventSourceSecondsSinceLastEventType(
        kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType);
    return (double)t;
}

// 操作前检查：屏幕锁定时拒绝；用户最近还在用键鼠时等一小段安静期，等不到就报
// USER_ACTIVE 并且不发出任何事件（DSH 的 inputGap 同类做法）。
// systemLevel=1 是系统键鼠/焦点（等待更久），0 是后台定向事件（更宽松）。
static int ensureReadyForInput(int systemLevel, int *outCode) {
    if (isScreenLocked()) {
        failWithCode(8, "SESSION_LOCKED: 屏幕已锁定，解锁后再操作桌面。");
        if (outCode) *outCode = 8;
        return 0;
    }
    double now = CFAbsoluteTimeGetCurrent();
    if (gGapChecked && now - gGapCheckedAt < 4.0) return 1;
    double quiet = systemLevel ? 0.5 : 0.35;
    double maxWait = systemLevel ? 2.0 : 1.0;
    double waited = 0;
    for (;;) {
        double idle = secondsSinceAnyInput();
        if (idle >= quiet) break;
        if (waited >= maxWait) {
            failWithCode(7,
                "USER_ACTIVE: 用户最近 %.2f 秒内还在使用键鼠（已等待 %.1f 秒仍未安静），"
                "本次没有发出任何输入。请等用户停手后再试，或先询问用户。",
                idle, maxWait);
            if (outCode) *outCode = 7;
            return 0;
        }
        usleep(40 * 1000);
        waited += 0.04;
    }
    gGapChecked = 1;
    gGapCheckedAt = now;
    return 1;
}

static CGPoint mousePos(void) {
    CGPoint p = CGPointMake(0, 0);
    CGEventRef e = CGEventCreate(NULL);
    if (e) {
        p = CGEventGetLocation(e);
        CFRelease(e);
    }
    return p;
}

static void post(CGEventRef e) {
    if (!e) return;
    CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
}

// 发给指定 pid 的定向事件：不移动系统鼠标、不切换前台 app。
// 返回 1 表示已投递（应用是否接受要读回验证）。
static int postToPid(pid_t pid, CGEventRef e, long windowId) {
    if (!e) return 0;
    if (windowId > 0) {
        CGEventSetIntegerValueField(e, kCGMouseEventWindowUnderMousePointer, windowId);
        CGEventSetIntegerValueField(
            e, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, windowId);
    }
    CGEventPostToPid(pid, e);
    CFRelease(e);
    return 1;
}

// CGWarpMouseCursorPosition 只挪光标、不产生事件；补一条 mouseMoved
// 让 hover / 光标形状 / 「鼠标进入」这类逻辑也能被 app 看到。
static void warpTo(double x, double y) {
    CGPoint p = CGPointMake(x, y);
    CGWarpMouseCursorPosition(p);
    post(CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, p, kCGMouseButtonLeft));
}

static void clickAt(double x, double y, int button, int count) {
    CGEventType downType = button ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
    CGEventType upType = button ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
    CGMouseButton mb = button ? kCGMouseButtonRight : kCGMouseButtonLeft;
    CGPoint p = CGPointMake(x, y);
    for (int i = 1; i <= count; i++) {
        CGEventRef d = CGEventCreateMouseEvent(NULL, downType, p, mb);
        // clickState 是双击 / 三击的唯一识别依据
        if (d) CGEventSetIntegerValueField(d, kCGMouseEventClickState, i);
        post(d);
        usleep(12 * 1000);
        CGEventRef u = CGEventCreateMouseEvent(NULL, upType, p, mb);
        if (u) CGEventSetIntegerValueField(u, kCGMouseEventClickState, i);
        post(u);
        if (i < count) usleep(35 * 1000);
    }
    usleep(20 * 1000);
}

// 包含该全局逻辑点、属于 pid 的前台顺序里第一个 layer-0 窗口
static long windowAtPointForPid(pid_t pid, double x, double y) {
    CFArrayRef wins = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    long found = 0;
    if (!wins) return 0;
    for (CFIndex i = 0; i < CFArrayGetCount(wins); i++) {
        CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
        CFNumberRef layer = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
        int lv = 0;
        if (layer) CFNumberGetValue(layer, kCFNumberIntType, &lv);
        if (lv != 0) continue;
        CFNumberRef pidv = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
        int owner = 0;
        if (!pidv) continue;
        CFNumberGetValue(pidv, kCFNumberIntType, &owner);
        if (owner != (int)pid) continue;
        CFDictionaryRef bd = (CFDictionaryRef)CFDictionaryGetValue(w, kCGWindowBounds);
        CGRect r = CGRectZero;
        if (!bd || !CGRectMakeWithDictionaryRepresentation(bd, &r)) continue;
        if (r.size.width < 2 || r.size.height < 2) continue;
        if (!CGRectContainsPoint(r, CGPointMake(x, y))) continue;
        CFNumberRef num = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowNumber);
        if (num) CFNumberGetValue(num, kCFNumberLongType, &found);
        break;
    }
    CFRelease(wins);
    return found;
}

// 后台定向点击：把 mouse down/up 直接投给目标 pid 的窗口（带 windowNumber 字段），
// 不移动系统指针、不抢焦点。很多 AppKit / Web 内容认这种事件；不认的 app 需要退回
// 显式的系统点击（click-el --foreground 或先 focus）。
static int clickPid(pid_t pid, double x, double y, int button, int count, long *outWindow) {
    long wid = windowAtPointForPid(pid, x, y);
    if (outWindow) *outWindow = wid;
    if (wid <= 0) return 0;
    CGEventType downType = button ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
    CGEventType upType = button ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
    CGMouseButton mb = button ? kCGMouseButtonRight : kCGMouseButtonLeft;
    CGPoint p = CGPointMake(x, y);
    for (int i = 1; i <= count; i++) {
        CGEventRef d = CGEventCreateMouseEvent(NULL, downType, p, mb);
        if (d) {
            CGEventSetIntegerValueField(d, kCGMouseEventClickState, i);
            postToPid(pid, d, wid);
        }
        usleep(12 * 1000);
        CGEventRef u = CGEventCreateMouseEvent(NULL, upType, p, mb);
        if (u) {
            CGEventSetIntegerValueField(u, kCGMouseEventClickState, i);
            postToPid(pid, u, wid);
        }
        if (i < count) usleep(35 * 1000);
    }
    usleep(20 * 1000);
    return 1;
}

// 拖拽要发中间态 mouseDragged：只发 down/up 会被多数 app 当成点击。
static void dragPath(double x1, double y1, double x2, double y2, int durationMs) {
    if (durationMs < 30) durationMs = 30;
    warpTo(x1, y1);
    usleep(80 * 1000);
    post(CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown,
                                 CGPointMake(x1, y1), kCGMouseButtonLeft));
    int steps = durationMs / 12;
    if (steps < 4) steps = 4;
    for (int i = 1; i <= steps; i++) {
        double t = (double)i / (double)steps;
        CGPoint p = CGPointMake(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
        post(CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDragged, p, kCGMouseButtonLeft));
        usleep(12 * 1000);
    }
    post(CGEventCreateMouseEvent(NULL, kCGEventLeftMouseUp,
                                 CGPointMake(x2, y2), kCGMouseButtonLeft));
    usleep(60 * 1000);
}

typedef struct {
    const char *name;
    CGKeyCode code;
    CGEventFlags flag;  // 修饰键对应的 mask；普通键为 0
    int isModifier;
} KeyDef;

// 键名 → ANSI 虚拟键码（与键盘布局无关；输入任意 Unicode 用 type 而不是这里）
static const KeyDef gKeyDefs[] = {
    // 命名键
    {"return", 0x24, 0, 0}, {"enter", 0x24, 0, 0}, {"keypadenter", 0x4C, 0, 0},
    {"tab", 0x30, 0, 0},
    {"esc", 0x35, 0, 0}, {"escape", 0x35, 0, 0},
    {"space", 0x31, 0, 0},
    {"delete", 0x33, 0, 0}, {"backspace", 0x33, 0, 0}, {"bksp", 0x33, 0, 0},
    {"del", 0x75, 0, 0}, {"forwarddelete", 0x75, 0, 0},
    {"up", 0x7E, 0, 0}, {"down", 0x7D, 0, 0},
    {"left", 0x7B, 0, 0}, {"right", 0x7C, 0, 0},
    {"home", 0x73, 0, 0}, {"end", 0x77, 0, 0},
    {"pageup", 0x74, 0, 0}, {"pagedown", 0x79, 0, 0},
    {"f1", 0x7A, 0, 0}, {"f2", 0x78, 0, 0}, {"f3", 0x63, 0, 0}, {"f4", 0x76, 0, 0},
    {"f5", 0x60, 0, 0}, {"f6", 0x61, 0, 0}, {"f7", 0x62, 0, 0}, {"f8", 0x64, 0, 0},
    {"f9", 0x65, 0, 0}, {"f10", 0x6D, 0, 0}, {"f11", 0x67, 0, 0}, {"f12", 0x6F, 0, 0},
    // 修饰键
    {"cmd", 0x37, kCGEventFlagMaskCommand, 1},
    {"command", 0x37, kCGEventFlagMaskCommand, 1},
    {"super", 0x37, kCGEventFlagMaskCommand, 1},
    {"meta", 0x37, kCGEventFlagMaskCommand, 1},
    {"shift", 0x38, kCGEventFlagMaskShift, 1},
    {"alt", 0x3A, kCGEventFlagMaskAlternate, 1},
    {"option", 0x3A, kCGEventFlagMaskAlternate, 1},
    {"opt", 0x3A, kCGEventFlagMaskAlternate, 1},
    {"ctrl", 0x3B, kCGEventFlagMaskControl, 1},
    {"control", 0x3B, kCGEventFlagMaskControl, 1},
    {"capslock", 0x39, kCGEventFlagMaskAlphaShift, 1},
    // 字符键（按 ANSI 位置；需要大写/符号时用 press 显式带 shift）
    {"a", 0x00, 0, 0}, {"s", 0x01, 0, 0}, {"d", 0x02, 0, 0}, {"f", 0x03, 0, 0},
    {"h", 0x04, 0, 0}, {"g", 0x05, 0, 0}, {"z", 0x06, 0, 0}, {"x", 0x07, 0, 0},
    {"c", 0x08, 0, 0}, {"v", 0x09, 0, 0}, {"b", 0x0B, 0, 0}, {"q", 0x0C, 0, 0},
    {"w", 0x0D, 0, 0}, {"e", 0x0E, 0, 0}, {"r", 0x0F, 0, 0}, {"y", 0x10, 0, 0},
    {"t", 0x11, 0, 0}, {"1", 0x12, 0, 0}, {"2", 0x13, 0, 0}, {"3", 0x14, 0, 0},
    {"4", 0x15, 0, 0}, {"6", 0x16, 0, 0}, {"5", 0x17, 0, 0}, {"9", 0x19, 0, 0},
    {"7", 0x1A, 0, 0}, {"8", 0x1C, 0, 0}, {"0", 0x1D, 0, 0}, {"o", 0x1F, 0, 0},
    {"u", 0x20, 0, 0}, {"i", 0x22, 0, 0}, {"p", 0x23, 0, 0}, {"l", 0x25, 0, 0},
    {"j", 0x26, 0, 0}, {"k", 0x28, 0, 0}, {"n", 0x2D, 0, 0}, {"m", 0x2E, 0, 0},
    // 符号键
    {"equal", 0x18, 0, 0}, {"plus", 0x18, 0, 0},
    {"minus", 0x1B, 0, 0},
    {"rightbracket", 0x1E, 0, 0},
    {"leftbracket", 0x21, 0, 0},
    {"quote", 0x27, 0, 0},
    {"semicolon", 0x29, 0, 0},
    {"backslash", 0x2A, 0, 0},
    {"comma", 0x2B, 0, 0},
    {"slash", 0x2C, 0, 0},
    {"period", 0x2F, 0, 0}, {"dot", 0x2F, 0, 0},
    {"grave", 0x32, 0, 0}, {"backtick", 0x32, 0, 0},
    {NULL, 0, 0, 0}
};

static const KeyDef *findKey(const char *name) {
    char n[64];
    size_t i;
    for (i = 0; name[i] && i < sizeof(n) - 1; i++) n[i] = (char)tolower((unsigned char)name[i]);
    n[i] = 0;
    for (int k = 0; gKeyDefs[k].name; k++) {
        if (strcmp(gKeyDefs[k].name, n) == 0) return &gKeyDefs[k];
    }
    return NULL;
}

static void postKey(CGKeyCode code, int down, CGEventFlags flags) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, code, down ? true : false);
    if (!e) return;
    if (flags) CGEventSetFlags(e, flags);
    if (gDeliveryPid > 0) CGEventPostToPid(gDeliveryPid, e);
    else CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
}

// 修饰键状态必须走 flagsChanged：发 keyDown/keyUp 时窗口服务器不会更新修饰位
static void postFlags(CGKeyCode code, CGEventFlags flags) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, code, true);
    if (!e) return;
    CGEventSetType(e, kCGEventFlagsChanged);
    CGEventSetFlags(e, flags);
    if (gDeliveryPid > 0) CGEventPostToPid(gDeliveryPid, e);
    else CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
}

static int cmdMove(double x, double y) {
    int code = 0;
    if (!ensureReadyForInput(1, &code)) return code;
    CGPoint before = mousePos();
    warpTo(x, y);
    // 原有 60ms + JS 等待 120ms 的读回窗口放在同一进程里，省掉两次 helper 启动。
    usleep(180 * 1000);
    CGPoint after = mousePos();
    printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f,\"before\":{\"x\":%.1f,\"y\":%.1f}}\n",
           after.x, after.y, before.x, before.y);
    return 0;
}

static int cmdPos(void) {
    CGPoint p = mousePos();
    printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f}\n", p.x, p.y);
    return 0;
}

// 逻辑点（CGEvent 坐标口径）；pixel* 才是截图 / Retina 2x 口径
static int cmdSize(void) {
    CGRect b = CGDisplayBounds(CGMainDisplayID());
    size_t pw = 0, ph = 0;
    displayPixelSize(CGMainDisplayID(), &pw, &ph);
    printf("{\"ok\":true,\"width\":%.0f,\"height\":%.0f,\"pixelWidth\":%zu,\"pixelHeight\":%zu}\n",
           b.size.width, b.size.height, pw, ph);
    return 0;
}

static int cmdClick(int hasXY, double x, double y, int button, int count) {
    int code = 0;
    if (!ensureReadyForInput(gDeliveryPid > 0 ? 0 : 1, &code)) return code;
    if (gDeliveryPid > 0) {
        double cx = x, cy = y;
        if (!hasXY) {
            CGPoint at = mousePos();
            cx = at.x;
            cy = at.y;
        }
        long wid = 0;
        if (!clickPid(gDeliveryPid, cx, cy, button, count, &wid)) {
            return failJson(
                "WINDOW_NOT_FOUND: 坐标 %.0f,%.0f 不在目标 App 的可见窗口里；"
                "请用窗口内坐标，或改用 tap <app> @id / click-el <app> @id。",
                cx, cy);
        }
        printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f,\"button\":\"%s\",\"count\":%d,"
               "\"delivery\":\"background\",\"windowId\":%ld}\n",
               cx, cy, button ? "right" : "left", count, wid);
        return 0;
    }
    if (hasXY) {
        warpTo(x, y);
        usleep(120 * 1000);
    }
    CGPoint at = mousePos();
    clickAt(at.x, at.y, button, count);
    printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f,\"button\":\"%s\",\"count\":%d}\n",
           at.x, at.y, button ? "right" : "left", count);
    return 0;
}

static int cmdDrag(double x1, double y1, double x2, double y2, int durationMs) {
    int code = 0;
    if (!ensureReadyForInput(1, &code)) return code;
    dragPath(x1, y1, x2, y2, durationMs);
    CGPoint after = mousePos();
    printf("{\"ok\":true,\"from\":{\"x\":%.1f,\"y\":%.1f},\"to\":{\"x\":%.1f,\"y\":%.1f},"
           "\"x\":%.1f,\"y\":%.1f}\n",
           x1, y1, x2, y2, after.x, after.y);
    return 0;
}

// dy > 0 = 向上滚（内容下移）；dx > 0 = 向左滚。与 NSEvent deltaY 同号。
static int cmdScroll(int dy, int dx) {
    int code = 0;
    if (!ensureReadyForInput(1, &code)) return code;
    CGEventRef e = CGEventCreateScrollWheelEvent(
        NULL, kCGScrollEventUnitLine, 2, (int32_t)dy, (int32_t)dx);
    if (!e) return failJson("创建滚轮事件失败");
    CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
    usleep(20 * 1000);
    printf("{\"ok\":true,\"dy\":%d,\"dx\":%d}\n", dy, dx);
    return 0;
}

// 整串一次发出：CGEventKeyboardSetUnicodeString 支持任意 Unicode，
// 不依赖键盘布局（按 keycode 拼 ASCII 在非美式布局下会打错字）。
static int cmdType(const char *utf8) {
    int code = 0;
    if (!ensureReadyForInput(gDeliveryPid > 0 ? 0 : 1, &code)) return code;
    size_t len = strlen(utf8);
    if (len == 0) return failJson("type 需要非空文本");
    CFStringRef s = CFStringCreateWithBytes(
        NULL, (const UInt8 *)utf8, (CFIndex)len, kCFStringEncodingUTF8, false);
    if (!s) return failJson("type 的文本不是合法 UTF-8");
    CFIndex n = CFStringGetLength(s);
    UniChar *chars = (UniChar *)malloc(sizeof(UniChar) * ((size_t)n + 1));
    if (!chars) { CFRelease(s); return failJson("内存不足"); }
    CFStringGetCharacters(s, CFRangeMake(0, n), chars);
    CFRelease(s);

    // 长文本分块发送：单个事件塞进上千个 UTF-16 单元时部分 app 会丢字。
    CFIndex chunk = 24;
    for (CFIndex offset = 0; offset < n; offset += chunk) {
        CFIndex count = n - offset > chunk ? chunk : n - offset;
        CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
        if (down) {
            CGEventKeyboardSetUnicodeString(down, (UniCharCount)count, chars + offset);
            if (gDeliveryPid > 0) CGEventPostToPid(gDeliveryPid, down);
            else CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
        if (up) {
            CGEventKeyboardSetUnicodeString(up, (UniCharCount)count, chars + offset);
            if (gDeliveryPid > 0) CGEventPostToPid(gDeliveryPid, up);
            else CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
        if (offset + chunk < n) usleep(4 * 1000);
    }
    free(chars);
    usleep(30 * 1000);
    printf("{\"ok\":true,\"chars\":%d,\"delivery\":\"%s\"}\n", (int)n,
           gDeliveryPid > 0 ? "background" : "system");
    return 0;
}

static int cmdKey(const char *name) {
    int chk = 0;
    if (!ensureReadyForInput(gDeliveryPid > 0 ? 0 : 1, &chk)) return chk;
    const KeyDef *k = findKey(name);
    if (!k) return failJson("未知键名: %s", name);
    if (k->isModifier) {
        postFlags(k->code, k->flag);
        usleep(20 * 1000);
        postFlags(k->code, 0);
    } else {
        postKey(k->code, 1, 0);
        usleep(15 * 1000);
        postKey(k->code, 0, 0);
    }
    // CGEventPost 是异步的：进程立刻退出会丢掉还没送达的事件
    usleep(30 * 1000);
    printf("{\"ok\":true,\"key\":\"%s\",\"code\":%d}\n", name, (int)k->code);
    return 0;
}

// "shift+cmd+4" → 按住修饰键、敲主键、逆序释放
static int cmdChord(const char *spec) {
    int chk = 0;
    if (!ensureReadyForInput(gDeliveryPid > 0 ? 0 : 1, &chk)) return chk;
    char buf[256];
    if (strlen(spec) >= sizeof(buf)) return failJson("组合键过长: %s", spec);
    snprintf(buf, sizeof(buf), "%s", spec);

    char *parts[8];
    int np = 0;
    char *p = buf;
    while (p && *p && np < 8) {
        char *plus = strchr(p, '+');
        if (plus) *plus = 0;
        while (*p == ' ') p++;
        char *end = p + strlen(p);
        while (end > p && end[-1] == ' ') *--end = 0;
        if (!*p || (plus && !plus[1])) return failJson("组合键不能有空段");
        parts[np++] = p;
        p = plus ? plus + 1 : NULL;
    }
    if (np == 0) return failJson("组合键为空");
    if (p && *p) return failJson("组合键最多支持 8 段");

    const KeyDef *defs[8];
    for (int i = 0; i < np; i++) {
        defs[i] = findKey(parts[i]);
        if (!defs[i]) return failJson("未知键名: %s（来自 %s）", parts[i], spec);
        // 所有参数都确认合法后才发事件，避免 cmd+a+b 出错时留下已按下的 cmd。
        if (i < np - 1 && !defs[i]->isModifier) {
            return failJson("%s 不是修饰键（组合键里除最后一个都必须是 cmd/shift/alt/ctrl）",
                            parts[i]);
        }
    }

    const KeyDef *mainKey = defs[np - 1];
    CGEventFlags flags = 0;
    for (int i = 0; i < np - 1; i++) {
        flags |= defs[i]->flag;
        postFlags(defs[i]->code, flags);
        usleep(12 * 1000);
    }

    if (mainKey->isModifier) {
        // 只按修饰键：按下再抬起，别留下粘滞状态
        postFlags(mainKey->code, flags | mainKey->flag);
        usleep(20 * 1000);
        postFlags(mainKey->code, flags);
    } else {
        postKey(mainKey->code, 1, flags);
        usleep(20 * 1000);
        postKey(mainKey->code, 0, flags);
    }

    for (int i = np - 2; i >= 0; i--) {
        flags = flags & ~defs[i]->flag;
        postFlags(defs[i]->code, flags);
        usleep(12 * 1000);
    }
    // 同上：等最后一批事件送达再退出，否则组合键会偶发「什么都没发生」
    usleep(30 * 1000);
    printf("{\"ok\":true,\"chord\":\"%s\"}\n", spec);
    return 0;
}

static int cmdFocus(const char *spec) {
    int chk = 0;
    if (!ensureReadyForInput(1, &chk)) return chk;
    pid_t pid = resolvePid(spec);
    if (pid <= 0) return failJson("找不到 app: %s", spec);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    AXError err = AXUIElementSetAttributeValue(app, kAXFrontmostAttribute, kCFBooleanTrue);
    printf("{\"ok\":%s,\"pid\":%d,\"code\":%d}\n",
           err == kAXErrorSuccess ? "true" : "false", (int)pid, (int)err);
    CFRelease(app);
    return err == kAXErrorSuccess ? 0 : 1;
}

// 点击元素：默认后台定向投递（不移动鼠标、不抢焦点）；--foreground 才走系统点击。
static int cmdClickEl(const char *spec, const char *target, int background, int button, int count) {
    Target t;
    char err[LBUF];
    if (!lookupTarget(spec, target, &t, err, sizeof(err))) return failJson("%s", err);
    if (!t.hasFrame) {
        CFRelease(t.el);
        return failJson("元素没有可见位置（不在屏幕内），无法点击");
    }
    double cx = t.cx, cy = t.cy;
    CFRelease(t.el);
    int chk = 0;
    if (!ensureReadyForInput(background ? 0 : 1, &chk)) return chk;
    if (background) {
        pid_t pid = resolvePid(spec);
        if (pid <= 0) return failJson("找不到 app: %s", spec);
        long wid = 0;
        if (!clickPid(pid, cx, cy, button, count, &wid)) {
            return failJson(
                "WINDOW_NOT_FOUND: 元素中心 %.0f,%.0f 不在该 App 的可见窗口里；"
                "可改用 click-el --foreground 或先 focus。",
                cx, cy);
        }
        printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f,\"button\":\"%s\",\"count\":%d,"
               "\"delivery\":\"background\",\"windowId\":%ld}\n",
               cx, cy, button ? "right" : "left", count, wid);
        return 0;
    }
    warpTo(cx, cy);
    usleep(120 * 1000);
    clickAt(cx, cy, button, count);
    printf("{\"ok\":true,\"x\":%.1f,\"y\":%.1f,\"button\":\"%s\",\"count\":%d,"
           "\"delivery\":\"system\"}\n",
           cx, cy, button ? "right" : "left", count);
    return 0;
}

// MARK: - 权限自检

// 老 SDK 没有这个符号：弱链接后为 NULL，再用一次 1x1 截图探测兜底。
extern bool CGPreflightScreenCaptureAccess(void) __attribute__((weak_import));

static int screenRecordingGranted(void) {
    if (CGPreflightScreenCaptureAccess) {
        return CGPreflightScreenCaptureAccess() ? 1 : 0;
    }
    // macOS 10.15 之前的系统没有这个 API，也没有别的公开探测方式
    // （CGWindowListCreateImage 在 macOS 15 SDK 已 obsoleted，不能用来兜底）。
    fprintf(stderr, "note: 本系统没有 CGPreflightScreenCaptureAccess，屏幕录制状态按未授权报告\n");
    return 0;
}

// 只报 AX / 屏幕录制两项：clang / CLT 由 desktop.mjs 检查（那属于运行时环境，不是权限）
static int cmdCheck(void) {
    int ax = AXIsProcessTrusted() ? 1 : 0;
    int sr = screenRecordingGranted();
    printf("{\"accessibility\":%s,\"screenRecording\":%s}\n",
           ax ? "true" : "false", sr ? "true" : "false");
    return 0;
}

// MARK: - 参数

typedef struct {
    const char *pos[12];
    int npos;
    int maxDepth;
    int depthSet;
    int limit;
    int limitSet;
    int menus;      // -1 = 按命令自动
    int timeoutMs;
    int button;     // 0 = left, 1 = right
    int count;
    int durationMs;
    int json;
    int full;
    int coords;
    int windowIndex; // -1 = 全部窗口
    int background;  // click-el：-1 默认（后台）、0 前台、1 后台
    const char *appSpec; // --app：定向输入的目标 app
} Opts;

static Opts parseArgs(int argc, char **argv) {
    Opts o;
    memset(&o, 0, sizeof(o));
    o.maxDepth = 24;
    o.limit = MAXNODES;
    o.menus = -1;
    o.timeoutMs = 5000;
    o.button = 0;
    o.count = 1;
    o.durationMs = 300;
    o.windowIndex = -1;
    o.background = -1;

    for (int i = 2; i < argc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "--depth") == 0 && i + 1 < argc) {
            o.maxDepth = atoi(argv[++i]);
            o.depthSet = 1;
        } else if (strcmp(a, "--limit") == 0 && i + 1 < argc) {
            o.limit = atoi(argv[++i]);
            o.limitSet = 1;
            if (o.limit <= 0 || o.limit > MAXNODES) o.limit = MAXNODES;
        } else if (strcmp(a, "--menus") == 0) {
            o.menus = 1;
        } else if (strcmp(a, "--no-menus") == 0) {
            o.menus = 0;
        } else if (strcmp(a, "--timeout") == 0 && i + 1 < argc) {
            o.timeoutMs = atoi(argv[++i]);
            if (o.timeoutMs <= 0) o.timeoutMs = 5000;
        } else if (strcmp(a, "--button") == 0 && i + 1 < argc) {
            o.button = strcmp(argv[++i], "right") == 0 ? 1 : 0;
        } else if (strcmp(a, "--count") == 0 && i + 1 < argc) {
            o.count = atoi(argv[++i]);
            if (o.count < 1) o.count = 1;
            if (o.count > 3) o.count = 3;
        } else if (strcmp(a, "--duration") == 0 && i + 1 < argc) {
            o.durationMs = atoi(argv[++i]);
            if (o.durationMs < 0) o.durationMs = 0;
        } else if (strcmp(a, "--window") == 0 && i + 1 < argc) {
            o.windowIndex = atoi(argv[++i]);
        } else if (strcmp(a, "--app") == 0 && i + 1 < argc) {
            o.appSpec = argv[++i];
        } else if (strcmp(a, "--full") == 0) {
            o.full = 1;
        } else if (strcmp(a, "--coords") == 0) {
            o.coords = 1;
        } else if (strcmp(a, "--background") == 0) {
            o.background = 1;
        } else if (strcmp(a, "--foreground") == 0) {
            o.background = 0;
        } else if (strcmp(a, "--json") == 0) {
            o.json = 1;
        } else if (o.npos < 12) {
            o.pos[o.npos++] = a;
        }
    }
    return o;
}

static void usage(void) {
    printf("{\"usage\":\"helper <command> [args]\",\"commands\":["
           "\"apps\",\"frontmost\",\"screens\",\"windows <app>\",\"winlist <app>\","
           "\"tree <app> [--depth N] [--limit N] [--menus]\","
           "\"find <app> <query> [--menus]\","
           "\"press <app> <query> [--menus] | press <mod+key>\","
           "\"chord <mod+key>\",\"setval <app> <query> <value>\","
           "\"focus <app>\",\"webtext <app>\",\"enable-ax <app>\","
           "\"wait-el <app> <q> [--timeout ms]\","
           "\"move <x> <y>\",\"pos\",\"size\","
           "\"click [x y] [--button left|right] [--count N]\","
           "\"drag <x1> <y1> <x2> <y2> [--duration ms]\","
           "\"scroll <dy> [dx]\",\"type <text>\",\"key <name>\",\"check\","
           "\"act <app> <target> <action>\",\"click-el <app> <target>\","
           "\"focus-el <app> <target>\",\"read-el <app> <target>\","
           "\"tree <app> [--window N] [--full] [--coords] [--json]\","
           "\"begin-batch\",\"session-state\",\"serve\"]}\n");
}

static void resetCommandState(void) {
    resetNodes();
    for (int i = 0; i < gMatchCount; i++) {
        if (gMatches[i].el) CFRelease((CFTypeRef)gMatches[i].el);
    }
    gMatchCount = 0;
    gMaxDepth = 24;
    gLimit = MAXNODES;
    gMenus = -1;
    gTimeoutMs = 5000;
    gScanDepth = 40;
    gVisits = 0;
    gTruncated = 0;
    gDeliveryPid = 0;
}

static int runCommand(int argc, char **argv) {
    resetCommandState();
    Opts o = parseArgs(argc, argv);
    gMaxDepth = o.maxDepth;
    gLimit = o.limit;
    gMenus = o.menus;
    gTimeoutMs = o.timeoutMs;

    const char *cmd = argv[1];

    // 锁屏时不操作桌面（读/写一样拒绝）；自检、环境查询和内部批次标记除外
    if (strcmp(cmd, "check") != 0 && strcmp(cmd, "commands") != 0 &&
        strcmp(cmd, "begin-batch") != 0 && strcmp(cmd, "session-state") != 0 &&
        strcmp(cmd, "wait") != 0 && isScreenLocked()) {
        return failWithCode(8, "SESSION_LOCKED: 屏幕已锁定，解锁后再操作桌面。");
    }

    if (o.appSpec && o.appSpec[0]) {
        if (strcmp(cmd, "type") != 0 && strcmp(cmd, "key") != 0 &&
            strcmp(cmd, "chord") != 0 && strcmp(cmd, "click") != 0) {
            return failJson("--app 只支持 type / key / chord(press 组合键) / click");
        }
        pid_t bg = resolvePid(o.appSpec);
        if (bg <= 0) return failJson("找不到 app: %s", o.appSpec);
        gDeliveryPid = bg;
    }

    if (strcmp(cmd, "check") == 0) return cmdCheck();
    if (strcmp(cmd, "begin-batch") == 0) {
        gGapChecked = 0;
        gGapCheckedAt = 0;
        printf("{\"ok\":true}\n");
        return 0;
    }
    if (strcmp(cmd, "session-state") == 0) {
        printf("{\"locked\":%s}\n", isScreenLocked() ? "true" : "false");
        return 0;
    }
    // --- 输入 ---
    if (strcmp(cmd, "pos") == 0) return cmdPos();
    if (strcmp(cmd, "size") == 0) return cmdSize();
    if (strcmp(cmd, "screens") == 0) return cmdScreens();
    if (strcmp(cmd, "move") == 0) {
        if (o.npos < 2) return failJson("用法 move <x> <y>");
        return cmdMove(atof(o.pos[0]), atof(o.pos[1]));
    }
    if (strcmp(cmd, "click") == 0) {
        int hasXY = o.npos >= 2;
        double x = hasXY ? atof(o.pos[0]) : 0;
        double y = hasXY ? atof(o.pos[1]) : 0;
        return cmdClick(hasXY, x, y, o.button, o.count);
    }
    if (strcmp(cmd, "drag") == 0) {
        if (o.npos < 4) return failJson("用法 drag <x1> <y1> <x2> <y2> [--duration ms]");
        return cmdDrag(atof(o.pos[0]), atof(o.pos[1]), atof(o.pos[2]), atof(o.pos[3]),
                       o.durationMs);
    }
    if (strcmp(cmd, "scroll") == 0) {
        if (o.npos < 1) return failJson("用法 scroll <dy> [dx]");
        int dy = atoi(o.pos[0]);
        int dx = o.npos >= 2 ? atoi(o.pos[1]) : 0;
        return cmdScroll(dy, dx);
    }
    if (strcmp(cmd, "type") == 0) {
        if (o.npos < 1) return failJson("用法 type <text>");
        return cmdType(o.pos[0]);
    }
    if (strcmp(cmd, "key") == 0) {
        if (o.npos < 1) return failJson("用法 key <name>");
        return cmdKey(o.pos[0]);
    }
    if (strcmp(cmd, "chord") == 0) {
        if (o.npos < 1) return failJson("用法 chord <mod+key>");
        return cmdChord(o.pos[0]);
    }
    if (strcmp(cmd, "paste") == 0) {
        // 兼容旧调用：paste <text> 等价于把文本写进剪贴板后发 cmd+v
        if (o.npos < 1) return failJson("用法 paste <text>");
        return failJson("paste 由 desktop.mjs 处理（剪贴板 + Cmd+V）");
    }

    // --- AX ---
    if (strcmp(cmd, "apps") == 0) {
        cmdApps();
        return 0;
    }
    if (strcmp(cmd, "frontmost") == 0) {
        cmdFrontmost();
        return 0;
    }
    if (strcmp(cmd, "windows") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        return cmdWindows(o.pos[0]);
    }
    if (strcmp(cmd, "winlist") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        return cmdWinList(o.pos[0]);
    }
    if (strcmp(cmd, "tree") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        if (o.json) {
            AXUIElementRef app = appElement(o.pos[0], NULL);
            gTruncated = 0;
            collectRoots(app, o.menus == 1 ? 1 : 0);
            printf("[");
            for (int i = 0; i < gCount; i++) printNodeJSON(&gNodes[i], i == gCount - 1);
            printf("]\n");
            if (gTruncated) {
                fprintf(stderr,
                    "note: 树已被截断（%d 节点 / 深度 %d 上限）。"
                    "find / webtext 走流式遍历不受此限；需要完整树时用 --limit / --depth 调大。\n",
                    gCount, gMaxDepth);
            }
            CFRelease(app);
            resetNodes();
            return 0;
        }
        int maxNodes = o.limitSet ? o.limit : 200;
        int maxDepth = o.depthSet ? o.maxDepth : 20;
        return cmdTreeCompact(o.pos[0], o.full, o.windowIndex, o.menus == 1 ? 1 : 0,
                              o.coords, maxNodes, maxDepth);
    }
    if (strcmp(cmd, "find") == 0) {
        if (o.npos < 2) return failJson("用法 find <app|pid> <query>");
        AXUIElementRef app = appElement(o.pos[0], NULL);
        gMatchCount = 0;
        walkRoots(app, 0, visitCollect, (void *)o.pos[1]);
        for (int a = 0; a < gMatchCount; a++) {
            for (int b = a + 1; b < gMatchCount; b++) {
                if (gMatches[b].score > gMatches[a].score) {
                    Node t = gMatches[a]; gMatches[a] = gMatches[b]; gMatches[b] = t;
                }
            }
        }
        if (gMatchCount > 30) gMatchCount = 30;
        printf("[");
        for (int a = 0; a < gMatchCount; a++) printNodeJSON(&gMatches[a], a == gMatchCount - 1);
        printf("]\n");
        CFRelease(app);
        for (int a = 0; a < gMatchCount; a++) {
            if (gMatches[a].el) CFRelease((CFTypeRef)gMatches[a].el);
        }
        gMatchCount = 0;
        return 0;
    }
    if (strcmp(cmd, "act") == 0) {
        if (o.npos < 3) return failJson("用法 act <app> <@id|query> <AXAction>");
        return cmdAct(o.pos[0], o.pos[1], o.pos[2]);
    }
    if (strcmp(cmd, "read-el") == 0) {
        if (o.npos < 2) return failJson("用法 read-el <app> <@id|query>");
        return cmdReadEl(o.pos[0], o.pos[1]);
    }
    if (strcmp(cmd, "focus-el") == 0) {
        if (o.npos < 2) return failJson("用法 focus-el <app> <@id|query>");
        return cmdFocusEl(o.pos[0], o.pos[1]);
    }
    if (strcmp(cmd, "click-el") == 0) {
        if (o.npos < 2) return failJson("用法 click-el <app> <@id|query> [--foreground]");
        int background = o.background == 0 ? 0 : 1;
        return cmdClickEl(o.pos[0], o.pos[1], background, o.button, o.count);
    }
    // press 一名两用：1 个参数是组合键，2 个及以上是 AXPress（老脚本的写法）
    if (strcmp(cmd, "press") == 0) {
        if (o.npos == 1) return cmdChord(o.pos[0]);
        if (o.npos < 2) return failJson("用法 press <app|pid> <@id|query> 或 press <mod+key>");
        Target t;
        char err[LBUF];
        if (!lookupTarget(o.pos[0], o.pos[1], &t, err, sizeof(err))) return failJson("%s", err);
        AXError aerr = AXUIElementPerformAction(t.el, kAXPressAction);
        if (aerr != kAXErrorSuccess) {
            CFRelease(t.el);
            return failJson("AXPress 失败 code=%d", (int)aerr);
        }
        char er[SBUF * 2], et[LBUF * 2];
        jsonEscape(t.role, er, sizeof(er));
        jsonEscape(t.title, et, sizeof(et));
        printf("{\"ok\":true,\"role\":\"%s\",\"title\":\"%s\",\"cx\":%.1f,\"cy\":%.1f}\n",
               er, et, t.cx, t.cy);
        CFRelease(t.el);
        return 0;
    }
    if (strcmp(cmd, "setval") == 0) {
        if (o.npos < 3) return failJson("用法 setval <app|pid> <@id|query> <value>");
        Target t;
        char err[LBUF];
        if (!lookupTarget(o.pos[0], o.pos[1], &t, err, sizeof(err))) return failJson("%s", err);
        CFStringRef val = CFStringCreateWithCString(NULL, o.pos[2], kCFStringEncodingUTF8);
        AXError aerr = AXUIElementSetAttributeValue(t.el, kAXValueAttribute, val);
        CFRelease(val);
        if (aerr != kAXErrorSuccess) {
            CFRelease(t.el);
            return failJson("设置 value 失败 code=%d", (int)aerr);
        }
        char er[SBUF * 2], et[LBUF * 2], ev[LBUF * 2];
        jsonEscape(t.role, er, sizeof(er));
        jsonEscape(t.title, et, sizeof(et));
        jsonEscape(o.pos[2], ev, sizeof(ev));
        printf("{\"ok\":true,\"role\":\"%s\",\"title\":\"%s\",\"value\":\"%s\"}\n", er, et, ev);
        CFRelease(t.el);
        return 0;
    }
    if (strcmp(cmd, "focus") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        return cmdFocus(o.pos[0]);
    }
    if (strcmp(cmd, "webtext") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        cmdWebtext(o.pos[0]);
        return 0;
    }
    if (strcmp(cmd, "enable-ax") == 0) {
        if (o.npos < 1) return failJson("需要 app|pid");
        cmdEnableAx(o.pos[0]);
        return 0;
    }
    if (strcmp(cmd, "wait-el") == 0) {
        if (o.npos < 2) return failJson("用法 wait-el <app|pid> <query> [--timeout ms]");
        return cmdWaitEl(o.pos[0], o.pos[1], gTimeoutMs);
    }
    if (strcmp(cmd, "wait") == 0) {
        int ms = o.npos >= 1 ? atoi(o.pos[0]) : 500;
        if (ms < 0) ms = 0;
        usleep((useconds_t)ms * 1000);
        printf("{\"ok\":true,\"waitedMs\":%d}\n", ms);
        return 0;
    }

    return failJson("未知命令 %s（用 helper 不带参数看命令表）", cmd);
}

// 把一条命令的原始 stdout 包装成一行 JSON 响应（serve 模式）。id 原样带回给调用方。
static void writeServeResponse(int exitCode, const char *out, size_t len, int reqId) {
    @autoreleasepool {
        NSString *s = [[NSString alloc] initWithBytes:out length:len encoding:NSUTF8StringEncoding];
        if (!s) s = [[NSString alloc] initWithString:@""];
        NSDictionary *resp = [NSDictionary dictionaryWithObjectsAndKeys:
            [NSNumber numberWithInt:exitCode], @"exit",
            [NSNumber numberWithInt:reqId], @"id", s, @"stdout", nil];
        NSData *d = [NSJSONSerialization dataWithJSONObject:resp options:0 error:nil];
        if (d) {
            fwrite(d.bytes, 1, d.length, stdout);
            fputc('\n', stdout);
        } else {
            fputs("{\"exit\":1,\"stdout\":\"\"}\n", stdout);
        }
        fflush(stdout);
        [s release];
    }
}

static void runServeMode(void) {
    gServeActive = 1;
    char *line = NULL;
    size_t cap = 0;
    ssize_t nread;
    while ((nread = getline(&line, &cap, stdin)) > 0) {
        @autoreleasepool {
            while (nread > 0 && (line[nread - 1] == '\n' || line[nread - 1] == '\r')) line[--nread] = 0;
            if (nread == 0) continue;
            NSData *data = [NSData dataWithBytes:line length:(NSUInteger)nread];
            NSError *jerr = nil;
            id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:&jerr];
            NSDictionary *reqDict = [obj isKindOfClass:[NSDictionary class]] ? (NSDictionary *)obj : nil;
            NSArray *argvArr = reqDict[@"argv"];
            int reqId = [reqDict[@"id"] isKindOfClass:[NSNumber class]]
                ? [reqDict[@"id"] intValue] : 0;
            if (![argvArr isKindOfClass:[NSArray class]] || argvArr.count == 0) {
                const char *bad = "{\"error\":\"bad request: expected {\\\"argv\\\":[\\\"cmd\\\",...]}\"}";
                writeServeResponse(1, bad, strlen(bad), reqId);
                continue;
            }
            // 请求里的 argv 只放命令本身（不含程序名）；内部补上 argv[0] 与 CLI 形态对齐。
            int reqCount = (int)argvArr.count;
            int argc = reqCount + 1;
            char **argv = (char **)calloc((size_t)argc + 1, sizeof(char *));
            argv[0] = strdup("helper");
            for (int i = 0; i < reqCount; i++) {
                id item = argvArr[i];
                if (![item isKindOfClass:[NSString class]]) item = [item description];
                argv[i + 1] = strdup([item UTF8String] ?: "");
            }
            char *buf = NULL;
            size_t buflen = 0;
            FILE *mem = open_memstream(&buf, &buflen);
            gOut = mem ? mem : stdout;
            volatile int vcode = 0;
            int jmp = setjmp(gServeRecover);
            if (jmp == 0) {
                vcode = runCommand(argc, argv);
            } else {
                vcode = jmp;
            }
            if (gOut != stdout) {
                fflush(gOut);
                fclose(gOut);
                gOut = NULL;
            }
            writeServeResponse(vcode, buf ? buf : "", buf ? buflen : 0, reqId);
            if (buf) free(buf);
            for (int i = 0; i < argc; i++) free(argv[i]);
            free(argv);
        }
    }
    free(line);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc >= 2 && strcmp(argv[1], "serve") == 0) {
            runServeMode();
            return 0;
        }
        if (argc < 2) { usage(); return 0; }
        return runCommand(argc, argv);
    }
}
