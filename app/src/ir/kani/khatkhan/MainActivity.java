package ir.kani.khatkhan;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * «خط‌خوان» for Android: the upstream Khatkhan browser reader (models,
 * onnxruntime-web, pdf.js) bundled in assets/www and served to the WebView
 * from inside the APK under https://khatkhan.local/ — no network, no
 * permissions. COOP/COEP headers on the intercepted responses make the page
 * cross-origin isolated, so the WASM reader can use several threads.
 * Native side only does what the page cannot: camera, file picking,
 * receiving shared files, saving/sharing exports, clipboard.
 */
public final class MainActivity extends Activity {
    private static final String TAG = "Khatkhan";
    private static final String HOST = "khatkhan.local";
    private static final int REQ_FILE = 41;
    private static final int REQ_CAMERA = 42;
    private static final int REQ_SAVE = 43;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private File cameraFile;
    private File pendingSave;
    private String pendingIncoming;   // JSON array, until the page takes it
    private boolean pageReady;
    private final Map<String, byte[]> assetCache = new ConcurrentHashMap<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                Log.i(TAG, msg.message() + " (" + msg.sourceId() + ":" + msg.lineNumber() + ")");
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                List<String> mimes = new ArrayList<>();
                if (params.getAcceptTypes() != null) {
                    for (String t : params.getAcceptTypes()) {
                        if (t != null && t.contains("/")) mimes.add(t.trim());
                    }
                }
                if (!mimes.isEmpty()) {
                    intent.putExtra(Intent.EXTRA_MIME_TYPES,
                            mimes.toArray(new String[0]));
                }
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    startActivityForResult(intent, REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    callback.onReceiveValue(null);
                    toast("برنامه‌ای برای انتخاب فایل پیدا نشد");
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                                                              WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!HOST.equals(uri.getHost())) {
                    // Nothing leaves the phone: outside requests are refused.
                    return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden",
                            headers(0), new ByteArrayInputStream(new byte[0]));
                }
                try {
                    String path = URLDecoder.decode(uri.getPath(), "UTF-8");
                    if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
                    byte[] data;
                    if (path.startsWith("/incoming/")) {
                        String name = path.substring("/incoming/".length());
                        if (name.contains("/") || name.contains("..")) return notFound();
                        data = readFile(new File(new File(getCacheDir(), "incoming"), name));
                        if (data == null) return notFound();
                    } else {
                        if (path.contains("..")) return notFound();
                        data = assetBytes("www" + path);
                        if (data == null) return notFound();
                    }
                    return new WebResourceResponse(mimeOf(path), null, 200, "OK",
                            headers(data.length), new ByteArrayInputStream(data));
                } catch (Exception e) {
                    Log.w(TAG, "serve failed: " + uri, e);
                    return notFound();
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (HOST.equals(uri.getHost())) return false;
                openExternal(uri.toString());
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                flushIncoming();
            }
        });

        handleIntent(getIntent());
        web.loadUrl("https://" + HOST + "/index.html");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    // ---------- serving bundled assets ----------
    private Map<String, String> headers(int length) {
        Map<String, String> h = new HashMap<>();
        h.put("Cross-Origin-Opener-Policy", "same-origin");
        h.put("Cross-Origin-Embedder-Policy", "require-corp");
        h.put("Cross-Origin-Resource-Policy", "same-origin");
        h.put("Cache-Control", "no-store");
        h.put("Content-Length", String.valueOf(length));
        return h;
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                headers(0), new ByteArrayInputStream(new byte[0]));
    }

    private byte[] assetBytes(String path) {
        byte[] cached = assetCache.get(path);
        if (cached != null) return cached;
        try (InputStream in = getAssets().open(path)) {
            byte[] data = readAll(in);
            assetCache.put(path, data);
            return data;
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toByteArray();
    }

    private static byte[] readFile(File f) {
        if (!f.isFile()) return null;
        try (InputStream in = new FileInputStream(f)) {
            return readAll(in);
        } catch (Exception e) {
            return null;
        }
    }

    private static String mimeOf(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".wasm")) return "application/wasm";
        if (p.endsWith(".ttf")) return "font/ttf";
        if (p.endsWith(".txt")) return "text/plain";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".pdf")) return "application/pdf";
        if (p.endsWith(".gz")) return "application/gzip";
        return "application/octet-stream";
    }

    // ---------- incoming shared / opened files ----------
    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        }
        if (!uris.isEmpty()) receiveUris(uris);
    }

    private void receiveUris(final List<Uri> uris) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSONArray arr = new JSONArray();
                for (Uri uri : uris) {
                    try {
                        String name = displayName(uri);
                        String mime = getContentResolver().getType(uri);
                        File dir = new File(getCacheDir(), "incoming");
                        if (!dir.exists()) dir.mkdirs();
                        String stored = System.currentTimeMillis() + "-" + safeName(name);
                        File out = new File(dir, stored);
                        try (InputStream in = getContentResolver().openInputStream(uri);
                             OutputStream os = new FileOutputStream(out)) {
                            if (in == null) throw new Exception("no stream");
                            byte[] buf = new byte[64 * 1024];
                            int n;
                            while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                        }
                        JSONObject o = new JSONObject();
                        o.put("url", "https://" + HOST + "/incoming/" + stored);
                        o.put("name", name);
                        o.put("mime", mime == null ? "" : mime);
                        arr.put(o);
                    } catch (Exception e) {
                        Log.w(TAG, "incoming failed: " + uri, e);
                    }
                }
                if (arr.length() == 0) {
                    runOnUiThread(new Runnable() {
                        @Override public void run() { toast("فایل ورودی باز نشد"); }
                    });
                    return;
                }
                pendingIncoming = arr.toString();
                runOnUiThread(new Runnable() {
                    @Override public void run() { flushIncoming(); }
                });
            }
        }).start();
    }

    private void flushIncoming() {
        if (!pageReady || pendingIncoming == null || web == null) return;
        String json = pendingIncoming;
        pendingIncoming = null;
        web.evaluateJavascript(
                "if(window.__incomingMany){window.__incomingMany(" + json + ")}"
                        + "else{window.__pendingIncoming=" + json + "}",
                null);
    }

    private String displayName(Uri uri) {
        String name = null;
        try (Cursor c = getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (i >= 0) name = c.getString(i);
            }
        } catch (Exception ignored) {
        }
        if (name == null || name.isEmpty()) {
            name = uri.getLastPathSegment();
            if (name == null || name.isEmpty()) name = "page.jpg";
        }
        return name;
    }

    private static String safeName(String name) {
        String n = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "file";
        if (n.length() > 120) n = n.substring(0, 120);
        return n;
    }

    private void toast(final String msg) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void openExternal(String url) {
        try {
            Uri uri = Uri.parse(url);
            String host = uri.getHost();
            if (!"https".equals(uri.getScheme())
                    || !("khatkhan.app".equals(host) || "github.com".equals(host))) return;
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception e) {
            toast("مرورگر باز نشد");
        }
    }

    // ---------- activity results ----------
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE) {
            if (fileCallback == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData clip = data.getClipData();
                    result = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        result[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        } else if (requestCode == REQ_CAMERA) {
            if (resultCode == RESULT_OK && cameraFile != null && cameraFile.length() > 0) {
                JSONArray arr = new JSONArray();
                try {
                    // Serve it through /incoming/ like a shared file.
                    File dir = new File(getCacheDir(), "incoming");
                    if (!dir.exists()) dir.mkdirs();
                    String stored = System.currentTimeMillis() + "-photo.jpg";
                    File out = new File(dir, stored);
                    try (InputStream in = new FileInputStream(cameraFile);
                         OutputStream os = new FileOutputStream(out)) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                    }
                    JSONObject o = new JSONObject();
                    o.put("url", "https://" + HOST + "/incoming/" + stored);
                    o.put("name", "photo.jpg");
                    o.put("mime", "image/jpeg");
                    arr.put(o);
                    pendingIncoming = arr.toString();
                    flushIncoming();
                } catch (Exception e) {
                    toast("عکس باز نشد");
                }
            }
            cameraFile = null;
        } else if (requestCode == REQ_SAVE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null
                    && pendingSave != null) {
                try (InputStream in = new FileInputStream(pendingSave);
                     OutputStream os = getContentResolver().openOutputStream(data.getData())) {
                    if (os == null) throw new Exception("no stream");
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                    toast("ذخیره شد");
                } catch (Exception e) {
                    toast("ذخیره نشد");
                }
            }
            pendingSave = null;
        }
    }

    // ---------- bridge called from the page ----------
    public final class Bridge {
        @JavascriptInterface
        public String consumeIncoming() {
            String json = pendingIncoming;
            pendingIncoming = null;
            return json == null ? "" : json;
        }

        @JavascriptInterface
        public void takePhoto() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        File dir = new File(getCacheDir(), "camera");
                        if (!dir.exists()) dir.mkdirs();
                        cameraFile = new File(dir,
                                "photo-" + System.currentTimeMillis() + ".jpg");
                        Uri uri = ShareProvider.uriFor("camera", cameraFile);
                        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                        intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
                        intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                                | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        intent.setClipData(ClipData.newRawUri("", uri));
                        startActivityForResult(intent, REQ_CAMERA);
                    } catch (Exception e) {
                        toast("برنامهٔ دوربین پیدا نشد");
                    }
                }
            });
        }

        @JavascriptInterface
        public void copyText(final String text) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    ClipboardManager cm = (ClipboardManager)
                            getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("خط‌خوان", text));
                }
            });
        }

        @JavascriptInterface
        public void shareText(final String text) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    Intent intent = new Intent(Intent.ACTION_SEND);
                    intent.setType("text/plain");
                    intent.putExtra(Intent.EXTRA_TEXT, text);
                    startActivity(Intent.createChooser(intent, "اشتراک‌گذاری متن"));
                }
            });
        }

        @JavascriptInterface
        public void saveFile(final String name, final String mime, final String b64) {
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        File dir = new File(getCacheDir(), "pending");
                        if (!dir.exists()) dir.mkdirs();
                        pendingSave = new File(dir, safeName(name));
                        writeBytes(pendingSave, Base64.decode(b64, Base64.DEFAULT));
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                                intent.addCategory(Intent.CATEGORY_OPENABLE);
                                intent.setType(mime.split(";")[0]);
                                intent.putExtra(Intent.EXTRA_TITLE, safeName(name));
                                try {
                                    startActivityForResult(intent, REQ_SAVE);
                                } catch (Exception e) {
                                    toast("برنامه‌ای برای ذخیره پیدا نشد");
                                }
                            }
                        });
                    } catch (Exception e) {
                        toast("ذخیره نشد");
                    }
                }
            }).start();
        }

        @JavascriptInterface
        public void shareFile(final String name, final String mime, final String b64) {
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        File dir = new File(getCacheDir(), "outputs");
                        if (!dir.exists()) dir.mkdirs();
                        final File out = new File(dir, safeName(name));
                        writeBytes(out, Base64.decode(b64, Base64.DEFAULT));
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                Uri uri = ShareProvider.uriFor("outputs", out);
                                Intent intent = new Intent(Intent.ACTION_SEND);
                                intent.setType(mime.split(";")[0]);
                                intent.putExtra(Intent.EXTRA_STREAM, uri);
                                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                intent.setClipData(ClipData.newRawUri("", uri));
                                startActivity(Intent.createChooser(intent, "اشتراک‌گذاری"));
                            }
                        });
                    } catch (Exception e) {
                        toast("اشتراک‌گذاری نشد");
                    }
                }
            }).start();
        }

        @JavascriptInterface
        public void openUrl(final String url) {
            runOnUiThread(new Runnable() {
                @Override public void run() { openExternal(url); }
            });
        }

        private void writeBytes(File f, byte[] data) throws Exception {
            try (OutputStream os = new FileOutputStream(f)) {
                os.write(data);
            }
        }
    }
}
