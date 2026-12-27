package il.co.oig.count;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Also hands the system installer the app update downloaded by the app itself (update/oig-count-update.apk, read only).
 * Hands the camera app one file in cache/photos to write a scan photo into, and the page that file back.
 * Not exported: other apps reach it only through a one-off URI permission granted with the camera intent.
 * Plain provider instead of androidx FileProvider so the app has no library dependencies.
 */
public class PhotoProvider extends ContentProvider {
    static final String DIR = "photos";
    static final String UPDATE_DIR = "update";
    static final String UPDATE_FILE = "oig-count-update.apk";
    static final String APK_MIME = "application/vnd.android.package-archive";

    static Uri uriFor(String authority, File f) {
        return new Uri.Builder().scheme("content").authority(authority).appendPath(f.getName()).build();
    }

    private File fileFor(Uri uri) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (UPDATE_FILE.equals(name) && uri.getPathSegments().size() == 1) return new File(new File(getContext().getCacheDir(), UPDATE_DIR), name);
        if (name == null || !name.matches("scan-\\d+\\.jpg") || uri.getPathSegments().size() != 1) throw new FileNotFoundException("bad uri");
        return new File(new File(getContext().getCacheDir(), DIR), name);
    }

    @Override public boolean onCreate() { return true; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = fileFor(uri);
        if (f.getName().equals(UPDATE_FILE) && !"r".equals(mode)) throw new FileNotFoundException("read only");
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String sel, String[] args, String sort) {
        try {
            File f = fileFor(uri);
            MatrixCursor c = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
            c.addRow(new Object[]{f.getName(), f.length()});
            return c;
        } catch (FileNotFoundException e) {
            return null;
        }
    }

    @Override public String getType(Uri uri) { return UPDATE_FILE.equals(uri.getLastPathSegment()) ? APK_MIME : "image/jpeg"; }
    @Override public Uri insert(Uri uri, ContentValues v) { return null; }
    @Override public int delete(Uri uri, String s, String[] a) { return 0; }
    @Override public int update(Uri uri, ContentValues v, String s, String[] a) { return 0; }
}
