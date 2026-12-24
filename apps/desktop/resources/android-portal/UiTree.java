import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/** One shell-owned UiAutomation connection. No TCP listener, package or idle wait. */
public final class UiTree {
    private static int remaining;
    private static boolean hasContent;
    private static boolean lostChild;
    private static boolean truncated;
    private static String truncatedReason;

    private static String windowTypeName(int type) {
        switch (type) {
            case AccessibilityWindowInfo.TYPE_APPLICATION:
                return "application";
            case AccessibilityWindowInfo.TYPE_INPUT_METHOD:
                return "input_method";
            case AccessibilityWindowInfo.TYPE_SYSTEM:
                return "system";
            case AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY:
                return "overlay";
            case AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER:
                return "split_divider";
            default:
                return "other";
        }
    }

    private static JSONObject node(AccessibilityNodeInfo n, int depth, boolean inWebView) throws Exception {
        if (remaining <= 0) {
            truncated = true;
            if (truncatedReason == null) truncatedReason = "node_cap";
            return null;
        }
        if (depth > 100) {
            truncated = true;
            if (truncatedReason == null) truncatedReason = "depth";
            return null;
        }
        remaining--;
        Rect r = new Rect();
        n.getBoundsInScreen(r);
        CharSequence cls = n.getClassName();
        boolean web = inWebView || (cls != null && cls.toString().contains("WebView"));
        boolean showingHint = Build.VERSION.SDK_INT >= 26 && n.isShowingHintText();
        JSONObject out = new JSONObject()
            .put("bounds", new JSONArray().put(r.left).put(r.top).put(r.right).put(r.bottom))
            .put("class", cls).put("package", n.getPackageName())
            .put("resourceId", n.getViewIdResourceName()).put("contentDescription", n.getContentDescription())
            .put("text", n.isPassword() ? null : n.getText()).put("password", n.isPassword())
            .put("showingHint", showingHint)
            .put("clickable", n.isClickable()).put("longClickable", n.isLongClickable())
            .put("scrollable", n.isScrollable()).put("focusable", n.isFocusable())
            .put("focused", n.isFocused()).put("enabled", n.isEnabled()).put("selected", n.isSelected())
            .put("checkable", n.isCheckable()).put("checked", n.isChecked());
        hasContent |= out.has("text") || out.has("contentDescription") || n.isClickable() || n.isScrollable();
        JSONArray children = new JSONArray();
        int childCount = n.getChildCount();
        for (int i = 0; i < childCount; i++) {
            AccessibilityNodeInfo child = n.getChild(i);
            if (child == null) {
                lostChild = true;
            } else {
                boolean visible = child.isVisibleToUser();
                if (!visible && web) {
                    Rect cr = new Rect();
                    child.getBoundsInScreen(cr);
                    visible = (cr.right > cr.left && cr.bottom > cr.top) || child.getChildCount() > 0;
                }
                if (visible) {
                    JSONObject childJson = node(child, depth + 1, web);
                    if (childJson != null) children.put(childJson);
                }
            }
        }
        return out.put("children", children);
    }

    public static void main(String[] args) throws Exception {
        // The shell wrapper also removes the temporary dex if startup fails.
        new File(args[0]).delete();
        // app_process has no application main looper. Recent Android versions
        // create a main-thread Handler while connecting the accessibility client.
        if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
        HandlerThread thread = new HandlerThread("ui-events");
        thread.start();
        try {
            Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
            UiAutomation ui = UiAutomation.class.getConstructor(Looper.class,
                Class.forName("android.app.IUiAutomationConnection")).newInstance(thread.getLooper(), connection);
            UiAutomation.class.getMethod("connect", int.class).invoke(ui, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            try {
                AccessibilityServiceInfo info = ui.getServiceInfo();
                info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
                ui.setServiceInfo(info);
                int lastWindow = -1;
                while (System.in.read() == 'T') {
                    // During navigation Android can publish an empty window
                    // before its controls. Don't wait on a settled canvas.
                    JSONObject payload = null;
                    int window = -1;
                    for (int attempt = 0; attempt < 4; attempt++) {
                        if (attempt > 0) Thread.sleep(30);
                        // On older images setServiceInfo clears this connection's
                        // accessibility cache before applying the same flags.
                        if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
                        else ui.setServiceInfo(info);
                        remaining = 10000;
                        hasContent = lostChild = truncated = false;
                        truncatedReason = null;

                        List<AccessibilityWindowInfo> rawWindows = ui.getWindows();
                        if (rawWindows != null && !rawWindows.isEmpty()) {
                            List<AccessibilityWindowInfo> sorted = new ArrayList<AccessibilityWindowInfo>(rawWindows);
                            for (int i = 1; i < sorted.size(); i++) {
                                AccessibilityWindowInfo cur = sorted.get(i);
                                int j = i - 1;
                                while (j >= 0 && sorted.get(j).getLayer() < cur.getLayer()) {
                                    sorted.set(j + 1, sorted.get(j));
                                    j--;
                                }
                                sorted.set(j + 1, cur);
                            }
                            JSONArray outWindows = new JSONArray();
                            boolean hadAppRoot = false;
                            for (AccessibilityWindowInfo w : sorted) {
                                int wType = w.getType();
                                if (wType == AccessibilityWindowInfo.TYPE_SYSTEM) continue;
                                Rect wb = new Rect();
                                w.getBoundsInScreen(wb);
                                JSONObject wObj = new JSONObject()
                                    .put("type", windowTypeName(wType))
                                    .put("layer", w.getLayer())
                                    .put("focused", w.isFocused())
                                    .put("active", w.isActive())
                                    .put("bounds", new JSONArray().put(wb.left).put(wb.top).put(wb.right).put(wb.bottom));
                                JSONArray content = new JSONArray();
                                if (wType != AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                                    AccessibilityNodeInfo wRoot = w.getRoot();
                                    if (wRoot != null) {
                                        if (window == -1 && w.isFocused()) window = wRoot.getWindowId();
                                        JSONObject walked = node(wRoot, 0, false);
                                        if (walked != null) {
                                            hadAppRoot = true;
                                            content.put(walked);
                                        }
                                    }
                                }
                                wObj.put("content", content);
                                outWindows.put(wObj);
                            }
                            if (hadAppRoot && outWindows.length() > 0) {
                                payload = new JSONObject()
                                    .put("truncated", truncated)
                                    .put("truncatedReason", truncatedReason)
                                    .put("windows", outWindows);
                                if (!lostChild && (hasContent || (window != -1 && window == lastWindow))) break;
                                continue;
                            }
                        }

                        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
                        if (root == null) {
                            payload = null;
                            continue;
                        }
                        window = root.getWindowId();
                        JSONObject walked = node(root, 0, false);
                        if (walked != null) {
                            if (truncated) {
                                walked.put("truncated", true);
                                walked.put("truncatedReason", truncatedReason);
                            }
                            payload = walked;
                        } else {
                            payload = null;
                        }
                        // A disappearing child can leave half of the old activity
                        // in the result when a new one opens during traversal.
                        if (!lostChild && (hasContent || window == lastWindow)) break;
                    }
                    lastWindow = window;
                    System.out.println(payload == null ? "{}" : payload.toString());
                    System.out.flush();
                }
            } finally {
                UiAutomation.class.getMethod("disconnect").invoke(ui);
            }
        } finally {
            thread.quit();
        }
    }
}
