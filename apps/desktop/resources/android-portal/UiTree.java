import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.File;
import org.json.JSONArray;
import org.json.JSONObject;

/** One shell-owned UiAutomation connection. No TCP listener, package or idle wait. */
public final class UiTree {
    private static int remaining;
    private static boolean hasContent;
    private static boolean lostChild;

    private static JSONObject node(AccessibilityNodeInfo n, int depth) throws Exception {
        if (--remaining < 0 || depth > 100) throw new IllegalStateException("Tree limit");
        Rect r = new Rect();
        n.getBoundsInScreen(r);
        JSONObject out = new JSONObject()
            .put("bounds", new JSONArray().put(r.left).put(r.top).put(r.right).put(r.bottom))
            .put("class", n.getClassName()).put("package", n.getPackageName())
            .put("resourceId", n.getViewIdResourceName()).put("contentDescription", n.getContentDescription())
            .put("text", n.isPassword() ? null : n.getText()).put("password", n.isPassword())
            .put("clickable", n.isClickable()).put("longClickable", n.isLongClickable())
            .put("scrollable", n.isScrollable()).put("focusable", n.isFocusable())
            .put("focused", n.isFocused()).put("enabled", n.isEnabled()).put("selected", n.isSelected())
            .put("checkable", n.isCheckable()).put("checked", n.isChecked());
        hasContent |= out.has("text") || out.has("contentDescription") || n.isClickable() || n.isScrollable();
        JSONArray children = new JSONArray();
        for (int i = 0; i < n.getChildCount(); i++) {
            AccessibilityNodeInfo child = n.getChild(i);
            if (child == null) lostChild = true;
            else if (child.isVisibleToUser()) children.put(node(child, depth + 1));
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
                info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
                ui.setServiceInfo(info);
                int lastWindow = -1;
                while (System.in.read() == 'T') {
                    // During navigation Android can publish an empty window
                    // before its controls. Don't wait on a settled canvas.
                    JSONObject tree = null;
                    int window = -1;
                    for (int attempt = 0; attempt < 4; attempt++) {
                        if (attempt > 0) Thread.sleep(30);
                        // On older images setServiceInfo clears this connection's
                        // accessibility cache before applying the same flags.
                        if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
                        else ui.setServiceInfo(info);
                        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
                        if (root == null) {
                            tree = null;
                            continue;
                        }
                        window = root.getWindowId();
                        remaining = 10000;
                        hasContent = lostChild = false;
                        tree = node(root, 0);
                        // A disappearing child can leave half of the old activity
                        // in the result when a new one opens during traversal.
                        if (!lostChild && (hasContent || window == lastWindow)) break;
                    }
                    lastWindow = window;
                    System.out.println(tree == null ? "{}" : tree.toString());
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
