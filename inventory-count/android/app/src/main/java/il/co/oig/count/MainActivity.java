package il.co.oig.count;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * The count screen of server2025 in a full-screen WebView.
 * It only ever opens https pages of that one host; anything else goes to the system browser.
 * It adds what a browser tab does not: no address bar, screen kept on, a clear Hebrew page when the
 * server cannot be reached (usually Tailscale off) with a button that opens Tailscale.
 */
public class MainActivity extends Activity {
    private static final String TAILSCALE_PKG = "com.tailscale.ipn";
    private static final String OFFLINE_PAGE = "file:///android_asset/offline.html";
    private static final int REQ_CAMERA_FOR_PAGE = 1;
    private static final int REQ_CAMERA_FOR_PHOTO = 2;
    private static final int REQ_FILE = 10;
    /** When Tailscale is up but this device has no access, the server never answers and the page would stay white. */
    private static final long LOAD_TIMEOUT_MS = 15000;

    private WebView web;
    private SharedPreferences prefs;
    private PermissionRequest pendingPermission;
    private ValueCallback<Uri[]> fileCallback;
    private WebChromeClient.FileChooserParams pendingChooser;
    private Uri photoUri;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private volatile boolean updating;
    private File pendingInstall;
    private final Runnable loadTimeout = () -> {
        web.stopLoading();
        showOffline();
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        prefs = getSharedPreferences("app", MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        applyInsets(root);
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " OIGCount/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);

        web.addJavascriptInterface(new Bridge(), "OIGApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.setDownloadListener(this::download);

        if (state != null && web.restoreState(state) != null) return;
        web.loadUrl(startUrl());
    }

    /** Android 15 draws apps edge to edge: keep the page clear of the status bar, navigation bar and keyboard. */
    private void applyInsets(View root) {
        root.setOnApplyWindowInsetsListener((v, in) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left, i.top, i.right, i.bottom);
            } else {
                v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(),
                        in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
            }
            return in;
        });
    }

    /** Reopen the company that was used last (OIG or Uniko), never a stale deep link. */
    private String startUrl() {
        String last = prefs.getString("origin", null);
        return last != null && isOurs(Uri.parse(last)) ? last : BuildConfig.DEFAULT_URL;
    }

    private static boolean isOurs(Uri u) {
        return u != null && "https".equals(u.getScheme()) && BuildConfig.HOST.equalsIgnoreCase(u.getHost());
    }

    private boolean tailscaleInstalled() {
        try {
            getPackageManager().getPackageInfo(TAILSCALE_PKG, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private void showOffline() {
        ui.removeCallbacks(loadTimeout);
        web.loadUrl(OFFLINE_PAGE + "?ts=" + (tailscaleInstalled() ? "1" : "0"));
    }

    private void openExternal(Uri u) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "אין אפליקציה שיכולה לפתוח את הקישור", Toast.LENGTH_SHORT).show();
        }
    }

    private void download(String url, String userAgent, String disposition, String mime, long length) {
        Uri u = Uri.parse(url);
        if (!isOurs(u)) { openExternal(u); return; }
        if (u.getPath() != null && u.getPath().endsWith(".apk")) { selfUpdate(url, userAgent); return; }
        try {
            String name = URLUtil.guessFileName(url, disposition, mime);
            DownloadManager.Request r = new DownloadManager.Request(u)
                    .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url))
                    .addRequestHeader("User-Agent", userAgent)
                    .setMimeType(mime)
                    .setTitle(name)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            Toast.makeText(this, "ההורדה התחילה: " + name, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Toast.makeText(this, "ההורדה נכשלה", Toast.LENGTH_LONG).show();
        }
    }

    // ---------- self update (1.2, Izik 27.12): "עדכון" opens the installer, no hunting in the notifications ----------

    private long versionOf(PackageInfo p) {
        return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
    }

    private void selfUpdate(String url, String userAgent) {
        if (updating) return;
        updating = true;
        Toast.makeText(this, "מוריד עדכון…", Toast.LENGTH_SHORT).show();
        String cookie = CookieManager.getInstance().getCookie(url);
        new Thread(() -> {
            String error = null;
            File out = null;
            try {
                File dir = new File(getCacheDir(), PhotoProvider.UPDATE_DIR);
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IllegalStateException("no cache dir");
                File tmp = new File(dir, PhotoProvider.UPDATE_FILE + ".part");
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(60000);
                c.setRequestProperty("User-Agent", userAgent);
                if (cookie != null) c.setRequestProperty("Cookie", cookie);
                if (c.getResponseCode() != 200) throw new IllegalStateException("HTTP " + c.getResponseCode());
                try (InputStream in = c.getInputStream(); OutputStream o = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[16384];
                    for (int n; (n = in.read(buf)) > 0; ) o.write(buf, 0, n);
                } finally {
                    c.disconnect();
                }
                out = new File(dir, PhotoProvider.UPDATE_FILE);
                if (out.exists() && !out.delete()) throw new IllegalStateException("cannot replace");
                if (!tmp.renameTo(out)) throw new IllegalStateException("cannot rename");
                // Only this app, and only a newer version. The installer itself refuses a different signature.
                PackageInfo got = getPackageManager().getPackageArchiveInfo(out.getPath(), 0);
                PackageInfo mine = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (got == null || !getPackageName().equals(got.packageName)) error = "הקובץ שהורד אינו עדכון של האפליקציה";
                else if (versionOf(got) <= versionOf(mine)) error = "האפליקציה כבר בגרסה העדכנית";
            } catch (Exception e) {
                error = "הורדת העדכון נכשלה. בדקו ש-Tailscale מחובר ונסו שוב";
            }
            final String err = error;
            final File apk = out;
            runOnUiThread(() -> {
                updating = false;
                if (err != null) Toast.makeText(this, err, Toast.LENGTH_LONG).show();
                else install(apk);
            });
        }).start();
    }

    private void install(File apk) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstall = apk;
            Toast.makeText(this, "פעם ראשונה בלבד: מפעילים \"אפשר מהמקור הזה\" וחוזרים", Toast.LENGTH_LONG).show();
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            } catch (ActivityNotFoundException e) {
                Toast.makeText(this, "לא נפתח מסך ההרשאה", Toast.LENGTH_LONG).show();
            }
            return;
        }
        pendingInstall = null;
        try {
            Intent i = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(PhotoProvider.uriFor(getPackageName() + ".photos", apk), PhotoProvider.APK_MIME)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "לא נפתח מסך ההתקנה", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingInstall != null && Build.VERSION.SDK_INT >= 26 && getPackageManager().canRequestPackageInstalls()) install(pendingInstall);
    }

    private boolean hasCamera() {
        return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    // ---------- camera for the page (live barcode scan) ----------

    private void grantCamera(PermissionRequest r) {
        r.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
    }

    // ---------- photo / file input ----------

    private void openChooser(WebChromeClient.FileChooserParams p) {
        if (p.isCaptureEnabled()) {
            if (!hasCamera()) {
                pendingChooser = p;
                requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA_FOR_PHOTO);
                return;
            }
            try {
                File dir = new File(getCacheDir(), PhotoProvider.DIR);
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IllegalStateException("no cache dir");
                File f = new File(dir, "scan-" + System.currentTimeMillis() + ".jpg");
                photoUri = PhotoProvider.uriFor(getPackageName() + ".photos", f);
                Intent cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                        .putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                        .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(cam, REQ_FILE);
                return;
            } catch (Exception e) {
                photoUri = null; // fall through to the picker
            }
        }
        try {
            startActivityForResult(p.createIntent(), REQ_FILE);
        } catch (ActivityNotFoundException e) {
            finishChooser(null);
        }
    }

    private void finishChooser(Uri[] result) {
        if (fileCallback != null) fileCallback.onReceiveValue(result);
        fileCallback = null;
        pendingChooser = null;
        photoUri = null;
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req != REQ_FILE) { super.onActivityResult(req, res, data); return; }
        if (res != RESULT_OK) { finishChooser(null); return; }
        if (photoUri != null) finishChooser(new Uri[]{photoUri});
        else finishChooser(WebChromeClient.FileChooserParams.parseResult(res, data));
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] results) {
        boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (req == REQ_CAMERA_FOR_PAGE && pendingPermission != null) {
            if (ok) grantCamera(pendingPermission); else pendingPermission.deny();
            pendingPermission = null;
        } else if (req == REQ_CAMERA_FOR_PHOTO && pendingChooser != null) {
            WebChromeClient.FileChooserParams p = pendingChooser;
            pendingChooser = null;
            if (ok) openChooser(p);
            else {
                Toast.makeText(this, "בלי הרשאת מצלמה אי אפשר לצלם", Toast.LENGTH_LONG).show();
                finishChooser(null);
            }
        }
    }

    // ---------- lifecycle ----------

    @Override
    public void onBackPressed() {
        // 1.3 (Izik 27.12): the Android back button does what the page's back arrow does (close the open item, back to
        // the scan box, previous screen). When the page has nothing left, the app goes to the background instead of closing.
        web.evaluateJavascript("(window.__oigBack && window.__oigBack()) ? 1 : 0", v -> {
            if ("1".equals(v)) return;
            if (web.canGoBack()) web.goBack(); else moveTaskToBack(true);
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacks(loadTimeout);
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        web.destroy();
        super.onDestroy();
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
            Uri u = r.getUrl();
            if (isOurs(u) || OFFLINE_PAGE.equals(u.toString())) return false;
            openExternal(u);
            return true;
        }

        @Override
        public void onPageStarted(WebView v, String url, Bitmap favicon) {
            ui.removeCallbacks(loadTimeout);
            if (isOurs(Uri.parse(url))) ui.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
        }

        @Override
        public void onPageCommitVisible(WebView v, String url) {
            ui.removeCallbacks(loadTimeout);
        }

        @Override
        public void onPageFinished(WebView v, String url) {
            ui.removeCallbacks(loadTimeout);
            Uri u = Uri.parse(url);
            if (isOurs(u)) {
                String origin = u.getScheme() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "") + "/";
                prefs.edit().putString("origin", origin).apply();
            }
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
            if (!r.isForMainFrame() || !isOurs(r.getUrl())) return;
            showOffline();
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest r) {
            boolean wantsCamera = false;
            for (String res : r.getResources()) if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) wantsCamera = true;
            if (!wantsCamera || !isOurs(r.getOrigin())) { r.deny(); return; }
            if (hasCamera()) { grantCamera(r); return; }
            if (pendingPermission != null) pendingPermission.deny();
            pendingPermission = r;
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA_FOR_PAGE);
        }

        @Override
        public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            openChooser(p);
            return true;
        }
    }

    /** Called from the offline page only (it is the only page that uses it). */
    private class Bridge {
        @JavascriptInterface
        public void retry() {
            runOnUiThread(() -> web.loadUrl(startUrl()));
        }

        @JavascriptInterface
        public void openTailscale() {
            runOnUiThread(() -> {
                Intent i = getPackageManager().getLaunchIntentForPackage(TAILSCALE_PKG);
                if (i != null) startActivity(i);
                else openExternal(Uri.parse("market://details?id=" + TAILSCALE_PKG));
            });
        }
    }
}
