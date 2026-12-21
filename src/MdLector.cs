using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("Lector MD")]
[assembly: System.Reflection.AssemblyProduct("Lector MD")]
[assembly: System.Reflection.AssemblyVersion("1.9.2.0")]

namespace MdLector
{
    static class Program
    {
        // Una tubería por usuario y sesión de Windows.
        public static readonly string PipeName = "MdLector-" + WindowsIdentity.GetCurrent().User.Value + "-" +
            Process.GetCurrentProcess().SessionId;

        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint pid);

        [STAThread]
        static void Main(string[] args)
        {
            bool first;
            var mutex = new Mutex(true, @"Local\MdLector-Instancia", out first);
            // Ya hay una ventana abierta: se le pasan los archivos para que los abra en pestañas.
            if (!first && SendToRunning(args)) return;

            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ReaderForm(args, first));
            GC.KeepAlive(mutex);
        }

        static bool SendToRunning(string[] args)
        {
            try
            {
                var paths = new List<string>();
                foreach (string a in args) { try { paths.Add(Path.GetFullPath(a)); } catch { } }
                // Identification: el servidor no puede suplantarnos.
                using (var c = new NamedPipeClientStream(".", PipeName, PipeDirection.Out, PipeOptions.None,
                    TokenImpersonationLevel.Identification))
                {
                    c.Connect(5000);
                    // Solo se envía a otra copia de este mismo programa (evita que otro proceso ocupe la tubería).
                    uint pid;
                    if (!GetNamedPipeServerProcessId(c.SafePipeHandle, out pid)) return false;
                    using (var server = Process.GetProcessById((int)pid))
                    {
                        if (!string.Equals(server.MainModule.FileName, Application.ExecutablePath,
                            StringComparison.OrdinalIgnoreCase)) return false;
                    }
                    AllowSetForegroundWindow((int)pid);
                    byte[] data = Encoding.UTF8.GetBytes(string.Join("\n", paths.ToArray()));
                    c.Write(data, 0, data.Length);
                    c.Flush();
                }
                return true;
            }
            catch { return false; }
        }
    }

    class Tab
    {
        public int Id;
        public string Path;
        public string Root;
        public int Retries;
        public readonly List<string> History = new List<string>();
        public FileSystemWatcher Watcher;
        public Encoding Enc;          // codificación con la que se leyó (se respeta al guardar)
        public DateTime StampTime;    // versión del disco en la que se basa lo que ve el usuario (aviso al sobrescribir)
        public long StampLen;
        public DateTime DiskTime;     // último estado del disco leído o escrito (evita recargas inútiles)
        public long DiskLen;
        public string Name;           // nombre de una pestaña sin archivo ("Sin título")
        public bool Missing;          // su archivo ya no existe en el disco (nombre en rojo)
        public string Host { get { return "t" + Id + ".mdlector"; } }
    }

    class ReaderForm : Form
    {
        const string AppHost = "app.mdlector";

        static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MdLector");
        static readonly string WindowFile = Path.Combine(DataDir, "window.txt");
        static readonly string SessionFile = Path.Combine(DataDir, "session.txt");
        bool sessionRestored; // solo al primer arranque de la vista, no tras una recarga por error
        static readonly string RecentFile = Path.Combine(DataDir, "recent.txt");
        const int MaxRecent = 10;
        List<string> recent; // documentos abiertos recientemente, el último primero

        readonly WebView2 web;
        readonly Task<CoreWebView2Environment> envTask;
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        readonly Dictionary<int, Tab> tabs = new Dictionary<int, Tab>();
        readonly HashSet<int> dirty = new HashSet<int>();
        readonly System.Windows.Forms.Timer reloadTimer = new System.Windows.Forms.Timer { Interval = 250 };
        readonly List<string> pending = new List<string>();
        readonly List<int> tabOrder = new List<int>(); // orden visible de las pestañas, según la página
        readonly HashSet<int> unsaved = new HashSet<int>(); // pestañas con cambios sin guardar
        int nextId = 1;
        Tab active;
        bool ready, closeConfirmed;
        string lastDir; // carpeta del último documento abierto (para "Guardar" de uno nuevo)

        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);

        public ReaderForm(string[] args, bool serve)
        {
            pending.AddRange(args);
            Text = "Lector MD";
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            MinimumSize = new Size(420, 320);
            RestoreWindow();

            bool dark = SystemIsDark();
            BackColor = dark ? Color.FromArgb(27, 29, 33) : Color.FromArgb(251, 251, 250);

            // El motor arranca ya, en paralelo con la creación de la ventana.
            if (serve) CleanProfile(); // solo la primera instancia: la otra (si la hay) tiene el perfil en uso
            envTask = CreateEnvironment();

            web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
            Controls.Add(web);

            reloadTimer.Tick += delegate
            {
                reloadTimer.Stop();
                var ids = new List<int>(dirty);
                dirty.Clear();
                var gone = new List<Tab>();
                foreach (int id in ids)
                {
                    Tab t;
                    if (!tabs.TryGetValue(id, out t) || t.Path == null) continue;
                    // El aviso del propio guardado (o un cambio solo de atributos) no se vuelve a leer.
                    try
                    {
                        var fi = new FileInfo(t.Path);
                        if (!fi.Exists)
                        {
                            // Borrado, movido o renombrado: la pestaña conserva el texto y se avisa.
                            t.Retries = 0;
                            if (!t.Missing) gone.Add(t);
                            continue;
                        }
                        if (!t.Missing && t.Retries == 0 && fi.LastWriteTimeUtc == t.DiskTime && fi.Length == t.DiskLen) continue;
                    }
                    catch { }
                    LoadIntoTab(t, t.Path, true, null, false);
                }
                if (gone.Count > 0) ReportMissing(gone);
            };
            Activated += delegate { if (goneQueue.Count > 0) BeginInvoke((Action)ShowMissing); };
            HandleCreated += delegate
            {
                SetDarkTitle(dark);
                if (serve) new Thread(PipeLoop) { IsBackground = true }.Start();
            };
            Load += async delegate { await Init(); };
            FormClosing += OnClosing;
            // Si cambian los monitores con la ventana abierta, la barra de título puede quedar fuera.
            EventHandler display = delegate
            {
                if (IsHandleCreated && !IsDisposed) BeginInvoke((Action)KeepTitleOnScreen);
            };
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged += display;
            FormClosed += delegate { Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= display; };
        }

        void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (!closeConfirmed && unsaved.Count > 0 && e.CloseReason != CloseReason.WindowsShutDown)
            {
                var r = MessageBox.Show(this, unsaved.Count == 1
                        ? "Hay un documento con cambios sin guardar.\n\n¿Guardarlo antes de salir?"
                        : "Hay " + unsaved.Count + " documentos con cambios sin guardar.\n\n¿Guardarlos antes de salir?",
                    "Lector MD", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Warning);
                if (r == DialogResult.Cancel) { e.Cancel = true; return; }
                if (r == DialogResult.Yes)
                {
                    // Se piden los textos a la página; al terminar de guardar todo, se cierra.
                    e.Cancel = true;
                    Post(new Dictionary<string, object> { { "type", "saveAll" } });
                    return;
                }
            }
            SaveWindow();
            SaveSession();
        }

        void Post(Dictionary<string, object> data)
        {
            if (web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(json.Serialize(data));
        }

        // ---------- instancia única ----------
        void PipeLoop()
        {
            // Solo el usuario actual puede conectarse a la tubería.
            var security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
                PipeAccessRights.FullControl, AccessControlType.Allow));
            const int MaxMessage = 64 * 1024;
            int failures = 0;
            while (failures < 20)
            {
                try
                {
                    using (var s = new NamedPipeServerStream(Program.PipeName, PipeDirection.In, 1,
                        PipeTransmissionMode.Byte, PipeOptions.None, 0, 0, security))
                    {
                        s.WaitForConnection();
                        var buf = new byte[MaxMessage];
                        int total = 0, n;
                        while (total < MaxMessage && (n = s.Read(buf, total, MaxMessage - total)) > 0) total += n;
                        string data = Encoding.UTF8.GetString(buf, 0, total);
                        BeginInvoke((Action)(() => ReceiveExternal(data)));
                        failures = 0;
                    }
                }
                catch { failures++; Thread.Sleep(500); }
            }
        }

        void ReceiveExternal(string data)
        {
            foreach (string p in data.Split('\n'))
                if (p.Trim().Length > 0 && IsMarkdown(p.Trim())) OpenPath(p.Trim(), null, null);
            if (WindowState == FormWindowState.Minimized) ShowWindow(Handle, 9);
            Activate();
            SetForegroundWindow(Handle);
        }

        // ---------- motor ----------
        // Menos procesos y memoria; sin servicios de red que un lector local no necesita.
        const string BrowserArgs =
            "--disable-gpu --in-process-gpu --renderer-process-limit=1 --disable-gpu-shader-disk-cache " +
            "--enable-features=NetworkServiceInProcess2 " +
            "--disable-background-networking --disable-component-update " +
            "--auth-server-allowlist=_ " + // nunca enviar credenciales de Windows (NTLM/Kerberos) a ningún servidor
            "--disable-features=msSmartScreenProtection,AutofillServerCommunication,OptimizationHints,Translate,SpareRendererForSitePerProcess";

        // Restos del perfil que un lector local no usa: componentes descargados antes de desactivar su
        // actualización (vídeo protegido, filtros, voz, guiones), informes de fallo y cachés de gráficos.
        // Ya no se vuelven a llenar; se borran antes de arrancar el motor. Si no existen, solo cuesta mirarlo.
        static readonly string[] ProfileJunk = {
            "WidevineCdm", "component_crx_cache", "extensions_crx_cache", "Subresource Filter", "Speech Recognition",
            "hyphen-data", @"Crashpad\reports", "GrShaderCache", "ShaderCache", "GPUPersistentCache",
            @"Default\GPUCache", @"Default\DawnGraphiteCache", @"Default\DawnWebGPUCache" };

        static void CleanProfile()
        {
            string ebw = Path.Combine(DataDir, @"WebView2\EBWebView");
            foreach (string d in ProfileJunk)
            {
                try
                {
                    string full = Path.Combine(ebw, d);
                    if (Directory.Exists(full)) Directory.Delete(full, true);
                }
                catch { }
            }
        }

        static Task<CoreWebView2Environment> CreateEnvironment()
        {
            try
            {
                Directory.CreateDirectory(DataDir);
                return CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"),
                    new CoreWebView2EnvironmentOptions(BrowserArgs));
            }
            catch (Exception ex)
            {
                var tcs = new TaskCompletionSource<CoreWebView2Environment>();
                tcs.SetException(ex);
                return tcs.Task;
            }
        }

        async Task Init()
        {
            try
            {
                await web.EnsureCoreWebView2Async(await envTask);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "No se pudo iniciar el motor de visualización (WebView2).\n\n" + ex.Message,
                    "Lector MD", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
                return;
            }

            var c = web.CoreWebView2;
            var st = c.Settings;
            st.AreDevToolsEnabled = false;
            st.IsStatusBarEnabled = false;
            st.IsZoomControlEnabled = true;
            st.AreBrowserAcceleratorKeysEnabled = true;
            st.AreHostObjectsAllowed = false;
            st.AreDefaultScriptDialogsEnabled = false;
            st.IsPasswordAutosaveEnabled = false;
            st.IsGeneralAutofillEnabled = false;
            st.IsReputationCheckingRequired = false; // solo contenido local; los enlaces web van al navegador
            c.SetVirtualHostNameToFolderMapping(AppHost, Path.Combine(BaseDir, "web"),
                CoreWebView2HostResourceAccessKind.Deny);

            // Nada de descargas, permisos (cámara, ubicación…) ni ventanas nuevas dentro de la app.
            c.DownloadStarting += delegate(object s, CoreWebView2DownloadStartingEventArgs e) { e.Cancel = true; };
            c.PermissionRequested += delegate(object s, CoreWebView2PermissionRequestedEventArgs e)
            {
                e.State = CoreWebView2PermissionState.Deny;
            };
            Resize += delegate
            {
                // Minimizada: el motor libera memoria.
                try
                {
                    c.MemoryUsageTargetLevel = WindowState == FormWindowState.Minimized
                        ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal;
                }
                catch { }
            };

            c.NavigationStarting += OnNavigationStarting;
            c.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e)
            {
                e.Handled = true;
                HandleLink(active, e.Uri, true);
            };
            c.WebMessageReceived += OnMessage;
            c.ProcessFailed += OnProcessFailed;
            // Imágenes de los documentos: las sirve la app (no hay carpeta mapeada al motor web).
            // Filtro "All": cualquier petición a *.mdlector se responde aquí (sin tocar la red ni el DNS);
            // solo las imágenes reciben contenido, el resto 404.
            c.AddWebResourceRequestedFilter("https://*.mdlector/*", CoreWebView2WebResourceContext.All);
            c.WebResourceRequested += OnImageRequested;
            c.Navigate(AppPage);
        }

        // Si el proceso que dibuja la página se cae, se recarga la interfaz y se reabren los documentos.
        void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited) return;
            bool lost = unsaved.Count > 0;
            var ids = new List<int>(tabs.Keys);
            ids.Sort((x, y) => OrderKey(x).CompareTo(OrderKey(y)));
            foreach (int id in ids)
            {
                Tab t = tabs[id];
                if (t.Path != null) pending.Add(t.Path);
                if (t.Watcher != null) { t.Watcher.EnableRaisingEvents = false; t.Watcher.Dispose(); }
            }
            tabs.Clear();
            tabOrder.Clear();
            dirty.Clear();
            unsaved.Clear();
            active = null;
            ready = false;
            pageLoaded = false;
            UpdateTitle();
            try { web.CoreWebView2.Navigate(AppPage); } catch { }
            if (lost)
                MessageBox.Show(this, "La vista se cerró por un error y se ha recargado.\nLos cambios que no estaban guardados se han perdido.",
                    "Lector MD", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        const string AppPage = "https://" + AppHost + "/index.html";
        bool pageLoaded;

        static readonly Dictionary<string, string> ImageTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".png", "image/png" }, { ".jpg", "image/jpeg" }, { ".jpeg", "image/jpeg" }, { ".gif", "image/gif" },
            { ".webp", "image/webp" }, { ".bmp", "image/bmp" }, { ".svg", "image/svg+xml" }, { ".ico", "image/x-icon" },
            { ".avif", "image/avif" }
        };
        const long MaxImageBytes = 64L * 1024 * 1024;

        void OnImageRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            Uri uri;
            if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out uri) ||
                uri.Host.Equals(AppHost, StringComparison.OrdinalIgnoreCase)) return;

            var env = web.CoreWebView2.Environment;
            Tab tab = null;
            foreach (Tab t in tabs.Values)
                if (uri.Host.Equals(t.Host, StringComparison.OrdinalIgnoreCase)) { tab = t; break; }

            string root = tab != null ? tab.Root : null;
            string urlPath = uri.AbsolutePath;
            if (root == null) { e.Response = env.CreateWebResourceResponse(null, 404, "Not Found", ""); return; }

            // El disco (o una unidad de red lenta) se consulta fuera del hilo de la interfaz.
            var deferral = e.GetDeferral();
            Task.Run(() =>
            {
                string type;
                string local = ResolveInRoot(root, urlPath);
                if (local == null || !ImageTypes.TryGetValue(Path.GetExtension(local) ?? "", out type)) return null;
                try
                {
                    // Se copia a memoria y se cierra el archivo: el motor no libera el flujo y el archivo
                    // quedaría en uso (no se podría mover ni expulsar la unidad).
                    using (var fs = new FileStream(local, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
                        64 * 1024, FileOptions.SequentialScan))
                    {
                        if (fs.Length > MaxImageBytes) return null;
                        var ms = new MemoryStream((int)fs.Length);
                        fs.CopyTo(ms);
                        ms.Position = 0;
                        return Tuple.Create((Stream)ms, type);
                    }
                }
                catch { }
                return null;
            }).ContinueWith(t =>
            {
                try
                {
                    var r = t.Status == TaskStatus.RanToCompletion ? t.Result : null;
                    e.Response = r != null
                        ? env.CreateWebResourceResponse(r.Item1, 200, "OK",
                            "Content-Type: " + r.Item2 + "\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-cache")
                        : env.CreateWebResourceResponse(null, 404, "Not Found", "");
                }
                catch { }
                finally { deferral.Complete(); }
            }, TaskScheduler.FromCurrentSynchronizationContext());
        }

        void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            // La única navegación permitida es la carga inicial de la interfaz.
            if (string.Equals(e.Uri, AppPage, StringComparison.OrdinalIgnoreCase) && !pageLoaded)
            {
                pageLoaded = true;
                return;
            }
            e.Cancel = true;
            if (e.Uri.StartsWith("https://" + AppHost + "/", StringComparison.OrdinalIgnoreCase)) return;
            if (e.Uri.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
            {
                string local = new Uri(e.Uri).LocalPath;
                if (!local.StartsWith(@"\\") && IsMarkdown(local)) OpenPath(local, null, null);
                return;
            }
            HandleLink(active, e.Uri, false);
        }

        void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!string.Equals(e.Source, AppPage, StringComparison.OrdinalIgnoreCase)) return;
            Dictionary<string, object> msg;
            try { msg = json.Deserialize<Dictionary<string, object>>(e.TryGetWebMessageAsString()); }
            catch { return; }

            Tab tab = null;
            int id;
            if (int.TryParse(Str(msg, "tab"), out id)) tabs.TryGetValue(id, out tab);

            switch (Str(msg, "type"))
            {
                case "ready":
                    ready = true;
                    if (!sessionRestored) { sessionRestored = true; RestoreSession(pending.Count == 0); }
                    SendRecent();
                    SendPlaces();
                    foreach (string p in pending) OpenPath(p, null, null);
                    pending.Clear();
                    break;
                case "open": ShowOpenDialog(); break;
                case "order":
                    tabOrder.Clear();
                    foreach (string part in Str(msg, "order").Split(','))
                        if (int.TryParse(part, out id)) tabOrder.Add(id);
                    break;
                case "activate":
                    active = tab;
                    UpdateTitle();
                    break;
                case "closeTab":
                    if (tab != null) CloseTab(tab);
                    break;
                case "reload":
                    if (tab != null && tab.Path != null) LoadIntoTab(tab, tab.Path, true, null, false);
                    break;
                case "back":
                    if (tab != null && tab.History.Count > 0 && !unsaved.Contains(tab.Id))
                    {
                        string prev = tab.History[tab.History.Count - 1];
                        tab.History.RemoveAt(tab.History.Count - 1);
                        if (File.Exists(prev)) LoadIntoTab(tab, prev, false, null, true);
                    }
                    break;
                case "link": HandleLink(tab, Str(msg, "href"), Str(msg, "newTab") == "True"); break;
                case "close": Close(); break;
                case "theme": SetDarkTitle(Str(msg, "dark") == "True"); break;
                case "folder":
                    if (tab != null && tab.Path != null) Explorer("/select,\"" + tab.Path + "\"");
                    break;
                case "listDir": SendDir(Str(msg, "path"), Str(msg, "req")); break;
                case "pickFolder": PickFolder(Str(msg, "path")); break;
                case "index": SendIndex(Str(msg, "path"), Str(msg, "req"), Str(msg, "force") == "True"); break;
                case "openFile":
                    string of = Str(msg, "path");
                    if (IsMarkdown(of)) OpenPath(of, null, null);
                    break;
                case "explore":
                    string ex = Str(msg, "path");
                    if (Directory.Exists(ex)) Explorer("\"" + ex + "\"");
                    break;
                case "dirty":
                    if (tab == null) break;
                    if (Str(msg, "dirty") == "True") unsaved.Add(tab.Id); else unsaved.Remove(tab.Id);
                    if (tab == active) UpdateTitle();
                    break;
                case "save": SaveTab(tab, Str(msg, "text"), Str(msg, "then"), Str(msg, "saveAs") == "True"); break;
                case "newDoc": NewDoc(); break;
                case "acceptDisk":
                    if (tab != null) { tab.StampTime = tab.DiskTime; tab.StampLen = tab.DiskLen; }
                    break;
                case "forgetRecent":
                    LoadRecent();
                    recent.RemoveAll(r => SamePath(r, Str(msg, "path")));
                    SaveRecent();
                    SendRecent();
                    break;
                case "askClose":
                    if (tab == null) break;
                    var answer = MessageBox.Show(this, "¿Guardar los cambios en «" + DisplayName(tab) + "»?",
                        "Lector MD", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Warning);
                    if (answer == DialogResult.Yes)
                        Post(new Dictionary<string, object> { { "type", "saveTab" }, { "tab", tab.Id }, { "then", "closeTab" } });
                    else if (answer == DialogResult.No)
                        Post(new Dictionary<string, object> { { "type", "closeTabNow" }, { "tab", tab.Id } });
                    break;
            }
        }

        // Posición visible de una pestaña; las que la página aún no ha ordenado van al final, por antigüedad.
        long OrderKey(int id)
        {
            int i = tabOrder.IndexOf(id);
            return i >= 0 ? i : (long)int.MaxValue + id;
        }

        static string DisplayName(Tab tab)
        {
            return tab.Path != null ? Path.GetFileName(tab.Path) : tab.Name;
        }

        void UpdateTitle()
        {
            Text = active != null
                ? (unsaved.Contains(active.Id) ? "● " : "") + DisplayName(active) + " — Lector MD"
                : "Lector MD";
        }

        // ---------- documento nuevo ----------
        int untitledCount;

        void NewDoc()
        {
            var t = new Tab { Id = nextId++ };
            untitledCount++;
            t.Name = untitledCount == 1 ? "Sin título" : "Sin título " + untitledCount;
            tabs[t.Id] = t;
            var data = new Dictionary<string, object>();
            data["type"] = "doc";
            data["tab"] = t.Id;
            data["base"] = "https://" + t.Host + "/"; // sin carpeta todavía: no se sirve ninguna imagen local
            data["name"] = t.Name;
            data["path"] = "";
            data["dir"] = "";
            data["text"] = "";
            data["keepScroll"] = false;
            data["canBack"] = false;
            data["hash"] = "";
            data["activate"] = true;
            data["untitled"] = true;
            Post(data);
        }

        // La ruta la elige la persona en el diálogo de Windows (nunca la página).
        string AskSavePath(Tab tab, string text)
        {
            using (var dlg = new SaveFileDialog())
            {
                dlg.Title = tab.Path == null ? "Guardar documento" : "Guardar como";
                dlg.Filter = "Markdown (*.md)|*.md|Todos los archivos (*.*)|*.*";
                dlg.DefaultExt = "md";
                dlg.AddExtension = true;
                dlg.FileName = SuggestName(tab, text);
                string dir = tab.Path != null ? Path.GetDirectoryName(tab.Path) : lastDir;
                if (dir != null && Directory.Exists(dir)) dlg.InitialDirectory = dir;
                return dlg.ShowDialog(this) == DialogResult.OK ? dlg.FileName : null;
            }
        }

        // Nombre sugerido: el del archivo, o el primer título "# …" del texto.
        static string SuggestName(Tab tab, string text)
        {
            if (tab.Path != null) return Path.GetFileName(tab.Path);
            string[] lines = text.Split('\n');
            for (int i = 0; i < lines.Length && i < 40; i++)
            {
                string l = lines[i].Trim();
                if (!l.StartsWith("# ")) continue;
                var sb = new StringBuilder();
                foreach (char ch in l.Substring(2).Trim())
                    if (Array.IndexOf(Path.GetInvalidFileNameChars(), ch) < 0) sb.Append(ch);
                string name = sb.ToString().Trim().TrimEnd('.');
                if (name.Length > 80) name = name.Substring(0, 80).Trim();
                if (name.Length > 0) return name + ".md";
            }
            return "documento.md";
        }

        // ---------- edición ----------
        // Solo se escribe en el archivo de la propia pestaña, o en el que se elija en el diálogo de Windows.
        void SaveTab(Tab tab, string text, string then, bool saveAs)
        {
            if (tab == null) return;
            var res = new Dictionary<string, object> { { "type", "saved" }, { "tab", tab.Id }, { "ok", false } };
            bool moved = false;
            try
            {
                if (text.Length > MaxFileBytes) throw new IOException("El documento supera 8 MB.");
                string path = tab.Path;
                if (path == null || saveAs)
                {
                    path = AskSavePath(tab, text);
                    if (path == null) { res["cancelled"] = true; Post(res); return; }
                    moved = !SamePath(path, tab.Path);
                }
                var fi = new FileInfo(path);
                if (!moved && fi.Exists && (fi.LastWriteTimeUtc != tab.StampTime || fi.Length != tab.StampLen) &&
                    MessageBox.Show(this, "«" + fi.Name + "» ha cambiado en el disco desde que lo abriste.\n\n" +
                        "¿Sobrescribirlo con tu versión?", "Lector MD", MessageBoxButtons.YesNo,
                        MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                {
                    res["cancelled"] = true;
                    Post(res);
                    return;
                }
                WriteAtomic(path, Encode(tab, text));
                if (moved) { tab.Path = path; Watch(tab); AddRecent(path); }
                else if (tab.Missing) { SetMissing(tab, false); Watch(tab); } // se ha vuelto a crear
                SetStamp(tab);
                unsaved.Remove(tab.Id);
                res["ok"] = true;
            }
            catch (Exception ex) { res["error"] = ex.Message; }
            Post(res);
            // Nueva ubicación: la pestaña pasa a ser ese archivo (nombre, carpeta, imágenes relativas).
            if (moved && (bool)res["ok"]) LoadIntoTab(tab, tab.Path, true, null, tab == active);
            if (tab == active) UpdateTitle();
            if (!(bool)res["ok"]) return;
            if (then == "closeTab") Post(new Dictionary<string, object> { { "type", "closeTabNow" }, { "tab", tab.Id } });
            else if (then == "quit" && unsaved.Count == 0) { closeConfirmed = true; BeginInvoke((Action)Close); }
        }

        // Misma codificación que el original; si un carácter no cabe en ella (ANSI), se pasa a UTF-8.
        static byte[] Encode(Tab tab, string text)
        {
            Encoding enc = tab.Enc ?? new UTF8Encoding(false);
            byte[] body;
            try
            {
                var strict = (Encoding)enc.Clone();
                strict.EncoderFallback = EncoderFallback.ExceptionFallback;
                body = strict.GetBytes(text);
            }
            catch (EncoderFallbackException)
            {
                enc = new UTF8Encoding(false);
                body = enc.GetBytes(text);
            }
            tab.Enc = enc;
            byte[] pre = enc.GetPreamble();
            if (pre.Length == 0) return body;
            var all = new byte[pre.Length + body.Length];
            Buffer.BlockCopy(pre, 0, all, 0, pre.Length);
            Buffer.BlockCopy(body, 0, all, pre.Length, body.Length);
            return all;
        }

        // Se escribe en un temporal y se sustituye: un corte a mitad no deja el documento a medias.
        static void WriteAtomic(string path, byte[] bytes)
        {
            string tmp = Path.Combine(Path.GetDirectoryName(path),
                "." + Path.GetFileName(path) + "." + Guid.NewGuid().ToString("N").Substring(0, 8) + ".tmp");
            FileStream fs;
            try { fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 64 * 1024); }
            catch (UnauthorizedAccessException)
            {
                // Carpeta sin permiso para crear archivos nuevos: escritura directa sobre el original.
                File.WriteAllBytes(path, bytes);
                return;
            }
            try
            {
                // Si falla al escribir (disco lleno, red caída), el original queda intacto y el error sube.
                using (fs)
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
            }
            catch { try { File.Delete(tmp); } catch { } throw; }
            try
            {
                if (File.Exists(path)) File.Replace(tmp, path, null, true); else File.Move(tmp, path);
            }
            catch (Exception ex)
            {
                // Unidades que no admiten la sustitución (algunas de red o FAT): el temporal ya está completo,
                // así que se copia encima. Si eso también falla, el error sube.
                if (!(ex is IOException || ex is NotSupportedException || ex is PlatformNotSupportedException))
                { try { File.Delete(tmp); } catch { } throw; }
                try { File.Copy(tmp, path, true); }
                finally { try { File.Delete(tmp); } catch { } }
            }
        }

        static void SetStamp(Tab tab, bool baseToo = true)
        {
            try
            {
                var fi = new FileInfo(tab.Path);
                tab.DiskTime = fi.LastWriteTimeUtc;
                tab.DiskLen = fi.Length;
                if (baseToo) { tab.StampTime = tab.DiskTime; tab.StampLen = tab.DiskLen; }
            }
            catch { }
        }

        // ---------- árbol de carpetas ----------
        // Se lista en segundo plano: una carpeta lenta o enorme no congela la ventana.
        void SendDir(string path, string req)
        {
            Task.Run(() => new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(BuildDir(path, req)))
                .ContinueWith(t =>
                {
                    if (IsDisposed) return;
                    // Siempre hay respuesta: si no, el árbol de la página se quedaría esperando.
                    string result = t.Status == TaskStatus.RanToCompletion ? t.Result : new JavaScriptSerializer().Serialize(
                        new Dictionary<string, object> { { "type", "dir" }, { "req", req }, { "path", path ?? "" },
                            { "name", path ?? "" }, { "error", true }, { "dirs", new object[0] }, { "files", new object[0] } });
                    try { BeginInvoke((Action)(() => { if (web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(result); })); }
                    catch (InvalidOperationException) { }
                });
        }

        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        // Lugares fijos del panel (las carpetas que fija el usuario las guarda la página).
        // Mismo orden que el panel del Explorador de Windows.
        void SendPlaces()
        {
            var items = new List<object>();
            var known = new[] {
                Tuple.Create(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Escritorio"),
                Tuple.Create(KnownFolder(new Guid("374DE290-123F-4565-9164-39C4925E467B")), "Descargas"),
                Tuple.Create(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "Documentos") };
            foreach (var k in known)
                if (!string.IsNullOrEmpty(k.Item1)) items.Add(new Dictionary<string, object> { { "name", k.Item2 }, { "path", k.Item1 } });
            Post(new Dictionary<string, object> { { "type", "places" }, { "items", items } });
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid id, uint flags, IntPtr token, out IntPtr path);

        // Carpetas que .NET Framework no conoce (Descargas): se pregunta a Windows, que sabe si el usuario la movió.
        static string KnownFolder(Guid id)
        {
            IntPtr p;
            if (SHGetKnownFolderPath(id, 0, IntPtr.Zero, out p) != 0) return null;
            try { return Marshal.PtrToStringUni(p); } finally { Marshal.FreeCoTaskMem(p); }
        }

        // ---------- elegir carpeta (diálogo moderno de Windows) ----------
        [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogCom { }

        [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileDialog
        {
            [PreserveSig] int Show(IntPtr parent);
            void SetFileTypes(uint count, IntPtr types);
            void SetFileTypeIndex(uint index);
            void GetFileTypeIndex(out uint index);
            void Advise(IntPtr events, out uint cookie);
            void Unadvise(uint cookie);
            void SetOptions(uint fos);
            void GetOptions(out uint fos);
            void SetDefaultFolder(IShellItem item);
            void SetFolder(IShellItem item);
            void GetFolder(out IShellItem item);
            void GetCurrentSelection(out IShellItem item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetFileName(out IntPtr name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IShellItem item);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem
        {
            void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
            void GetParent(out IShellItem parent);
            void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
            void GetAttributes(uint mask, out uint attribs);
            void Compare(IShellItem other, uint hint, out int order);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);

        const uint FosPickFolders = 0x20, FosForceFileSystem = 0x40, FosPathMustExist = 0x800;
        const uint SigdnFileSysPath = 0x80058000;

        // La ruta la elige la persona en el diálogo de Windows; la página solo recibe el resultado.
        void PickFolder(string start)
        {
            string chosen = null;
            IFileDialog dlg = null;
            try
            {
                dlg = (IFileDialog)new FileOpenDialogCom();
                dlg.SetOptions(FosPickFolders | FosForceFileSystem | FosPathMustExist);
                dlg.SetTitle("Añadir carpeta a Lugares");
                dlg.SetOkButtonLabel("Añadir");
                if (!string.IsNullOrEmpty(start) && Directory.Exists(start))
                {
                    IShellItem folder;
                    SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out folder);
                    dlg.SetFolder(folder);
                }
                if (dlg.Show(Handle) == 0)
                {
                    IShellItem item;
                    dlg.GetResult(out item);
                    item.GetDisplayName(SigdnFileSysPath, out chosen);
                }
            }
            catch { chosen = null; }
            finally { if (dlg != null) Marshal.ReleaseComObject(dlg); }
            if (!string.IsNullOrEmpty(chosen))
                Post(new Dictionary<string, object> { { "type", "pickedFolder" }, { "path", chosen } });
        }

        // ---------- índice para el buscador ----------
        // Rutas relativas de los documentos Markdown bajo una carpeta, por niveles (lo cercano primero), enviadas
        // por tandas para que los primeros resultados salgan enseguida. La página filtra sobre esta lista al escribir.
        // Con límites de cantidad, profundidad y tiempo, y una caché breve por carpeta.
        const int MaxIndexFiles = 20000, MaxIndexScanned = 400000, MaxIndexDepth = 12, MaxIndexMs = 6000;
        const int IndexFreshMs = 60000;
        static readonly HashSet<string> SkipDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "node_modules", "bin", "obj", "target", "build", "dist", "out", "vendor", "packages", "bower_components",
              "__pycache__", "venv", "site-packages", "coverage", "AppData" };

        class IndexCache { public string Root; public List<string> Files; public bool Truncated; public DateTime At; }
        readonly Dictionary<string, IndexCache> indexCache = new Dictionary<string, IndexCache>(StringComparer.OrdinalIgnoreCase);

        void SendIndex(string path, string req, bool force)
        {
            string key;
            try { key = Path.GetFullPath(string.IsNullOrEmpty(path) ? "." : path).TrimEnd('\\'); } catch { key = path ?? ""; }
            IndexCache hit;
            if (!force && indexCache.TryGetValue(key, out hit) && (DateTime.UtcNow - hit.At).TotalMilliseconds < IndexFreshMs)
            {
                PostIndex(req, hit.Root, hit.Files, hit.Truncated, true, null);
                return;
            }
            Task.Run(() =>
            {
                var all = new List<string>();
                BuildIndex(path, (root, chunk, truncated, done, error) =>
                {
                    all.AddRange(chunk);
                    string json = IndexJson(req, root, chunk, truncated, done, error);
                    try
                    {
                        BeginInvoke((Action)(() =>
                        {
                            if (done && error == null)
                                indexCache[key] = new IndexCache { Root = root, Files = all, Truncated = truncated, At = DateTime.UtcNow };
                            if (web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(json);
                        }));
                    }
                    catch (InvalidOperationException) { }
                });
            });
        }

        static string IndexJson(string req, string root, List<string> files, bool truncated, bool done, string error)
        {
            var data = new Dictionary<string, object> { { "type", "index" }, { "req", req }, { "root", root ?? "" },
                { "files", files }, { "truncated", truncated }, { "done", done } };
            if (error != null) data["error"] = error;
            return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(data);
        }

        void PostIndex(string req, string root, List<string> files, bool truncated, bool done, string error)
        {
            if (web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(IndexJson(req, root, files, truncated, done, error));
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr FindFirstFileEx(string name, int infoLevel, out WIN32_FIND_DATA data, int searchOp, IntPtr filter, int flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern bool FindNextFile(IntPtr h, out WIN32_FIND_DATA data);
        const int FindExInfoBasic = 1, FindExSearchNameMatch = 0, FindFirstExLargeFetch = 2;

        // Recorrido con la API de Windows (sin crear un objeto por entrada y pidiendo los datos por lotes):
        // bastante más rápido que DirectoryInfo en árboles grandes. emit(root, nuevos, truncado, terminado, error).
        static void BuildIndex(string path, Action<string, List<string>, bool, bool, string> emit)
        {
            var chunk = new List<string>();
            string root = path;
            bool truncated = false;
            try
            {
                if (string.IsNullOrEmpty(path)) path = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
                root = Path.GetFullPath(path);
                string prefix = root.TrimEnd('\\') + "\\";
                var clock = Stopwatch.StartNew();
                long nextEmit = 150;
                var queue = new Queue<KeyValuePair<string, int>>();
                queue.Enqueue(new KeyValuePair<string, int>(prefix, 0));
                int scanned = 0, found = 0;
                while (queue.Count > 0)
                {
                    if (found >= MaxIndexFiles || scanned >= MaxIndexScanned || clock.ElapsedMilliseconds > MaxIndexMs)
                    { truncated = true; break; }
                    var cur = queue.Dequeue();
                    WIN32_FIND_DATA d;
                    IntPtr h = FindFirstFileEx(cur.Key + "*", FindExInfoBasic, out d, FindExSearchNameMatch, IntPtr.Zero, FindFirstExLargeFetch);
                    if (h == new IntPtr(-1)) continue; // sin acceso: se sigue con las demás
                    try
                    {
                        do
                        {
                            scanned++;
                            string name = d.cFileName;
                            var a = (FileAttributes)d.dwFileAttributes;
                            if (name == "." || name == ".." || name.StartsWith(".") || (a & FileAttributes.Hidden) != 0) continue;
                            if ((a & FileAttributes.Directory) != 0)
                            {
                                if ((a & FileAttributes.System) != 0 || cur.Value >= MaxIndexDepth || SkipDirs.Contains(name)) continue;
                                if ((a & FileAttributes.ReparsePoint) != 0 && d.dwReserved0 == ReparseTagSymlink) continue;
                                queue.Enqueue(new KeyValuePair<string, int>(cur.Key + name + "\\", cur.Value + 1));
                            }
                            else if (IsMarkdown(name) && !name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase))
                            {
                                chunk.Add((cur.Key + name).Substring(prefix.Length));
                                if (++found >= MaxIndexFiles) break;
                            }
                        } while (FindNextFile(h, out d));
                    }
                    finally { FindClose(h); }
                    if (clock.ElapsedMilliseconds >= nextEmit && chunk.Count > 0)
                    {
                        emit(root, chunk, false, false, null);
                        chunk = new List<string>();
                        nextEmit = clock.ElapsedMilliseconds + 300;
                    }
                }
            }
            catch (Exception e) { emit(root, chunk, truncated, true, e.Message); return; }
            emit(root, chunk, truncated, true, null);
        }

        static Dictionary<string, object> BuildDir(string path, string req)
        {
            var data = new Dictionary<string, object>();
            data["type"] = "dir";
            data["req"] = req;
            var dirs = new List<object>();
            var files = new List<object>();
            try
            {
                if (string.IsNullOrEmpty(path))
                    path = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
                path = Path.GetFullPath(path);
                var info = new DirectoryInfo(path);
                data["parent"] = info.Parent != null ? info.Parent.FullName : null;
                data["name"] = info.Parent != null ? info.Name : info.FullName;

                // Límites: se muestran como mucho 3000 elementos y se examinan como mucho 50000.
                const int MaxEntries = 3000, MaxScanned = 50000;
                int scanned = 0;
                var subdirs = new List<DirectoryInfo>();
                foreach (var d in info.EnumerateDirectories())
                {
                    if (++scanned > MaxScanned) break;
                    if ((d.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0 || d.Name.StartsWith(".")) continue;
                    if ((d.Attributes & FileAttributes.ReparsePoint) != 0 && IsSymlink(d.FullName)) continue;
                    subdirs.Add(d);
                    if (subdirs.Count >= MaxEntries) break;
                }
                subdirs.Sort((a, b) => StringComparer.CurrentCultureIgnoreCase.Compare(a.Name, b.Name));
                foreach (var d in subdirs)
                    dirs.Add(new Dictionary<string, object> { { "name", d.Name }, { "path", d.FullName } });

                var mds = new List<FileInfo>();
                foreach (var f in info.EnumerateFiles())
                {
                    if (++scanned > MaxScanned) break;
                    if ((f.Attributes & FileAttributes.Hidden) != 0 || !IsMarkdown(f.Name) ||
                        string.Equals(f.Extension, ".txt", StringComparison.OrdinalIgnoreCase)) continue;
                    mds.Add(f);
                    if (mds.Count >= MaxEntries) break;
                }
                mds.Sort((a, b) => StringComparer.CurrentCultureIgnoreCase.Compare(a.Name, b.Name));
                foreach (var f in mds)
                    files.Add(new Dictionary<string, object> { { "name", f.Name }, { "path", f.FullName },
                        { "mtime", (long)(f.LastWriteTimeUtc - Epoch).TotalMilliseconds } });
            }
            catch (Exception e) { data["error"] = e.Message; }
            data["path"] = path;
            data["dirs"] = dirs;
            data["files"] = files;
            return data;
        }

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) : "";
        }

        void ShowOpenDialog()
        {
            using (var dlg = new OpenFileDialog())
            {
                dlg.Title = "Abrir documentos Markdown";
                dlg.Multiselect = true;
                dlg.Filter = "Markdown (*.md;*.markdown;*.mdown;*.mkd)|*.md;*.markdown;*.mdown;*.mkd;*.mkdn|Texto (*.txt)|*.txt|Todos los archivos (*.*)|*.*";
                if (active != null && active.Path != null) dlg.InitialDirectory = Path.GetDirectoryName(active.Path);
                else if (lastDir != null) dlg.InitialDirectory = lastDir;
                if (dlg.ShowDialog(this) == DialogResult.OK)
                    foreach (string f in dlg.FileNames) OpenPath(f, null, null);
            }
        }

        // target == null → pestaña nueva (o la que ya tenga ese archivo)
        void OpenPath(string path, Tab target, string hash)
        {
            if (!ready) { pending.Add(path); return; }
            try { path = Path.GetFullPath(path); } catch { }
            if (!File.Exists(path))
            {
                MessageBox.Show(this, "No se encuentra el archivo:\n" + path, "Lector MD",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            if (target == null)
            {
                foreach (Tab t in tabs.Values)
                    if (SamePath(t.Path, path)) { LoadIntoTab(t, path, true, hash, true); return; }
                // Pestaña nueva en blanco y sin escribir: el archivo se abre en ella.
                if (active != null && active.Path == null && !unsaved.Contains(active.Id)) target = active;
                else
                {
                    target = new Tab { Id = nextId++ };
                    tabs[target.Id] = target;
                }
            }
            else if (!SamePath(target.Path, path))
            {
                // Con cambios sin guardar, el enlace se abre en otra pestaña para no perderlos.
                if (unsaved.Contains(target.Id)) { OpenPath(path, null, hash); return; }
                if (target.Path != null) target.History.Add(target.Path);
            }
            LoadIntoTab(target, path, false, hash, true);
        }

        void ReadFailed(Tab tab, Exception ex)
        {
            // Pestaña creada para este archivo y aún vacía: se descarta.
            if (tab.Path == null && tab.Name == null) tabs.Remove(tab.Id);
            MessageBox.Show(this, "No se pudo leer el archivo:\n" + ex.Message, "Lector MD",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        void LoadIntoTab(Tab tab, string path, bool keepScroll, string hash, bool activate)
        {
            string text;
            Encoding enc;
            try { text = ReadText(path, out enc); tab.Retries = 0; }
            catch (IOException ex)
            {
                // Bloqueado mientras otro programa lo guarda: unos pocos reintentos y se deja.
                if (keepScroll) { if (++tab.Retries <= 8) { dirty.Add(tab.Id); reloadTimer.Start(); } }
                else ReadFailed(tab, ex);
                return;
            }
            catch (Exception ex)
            {
                // Recargas automáticas: en silencio. Aperturas: avisar.
                if (!keepScroll) ReadFailed(tab, ex);
                return;
            }

            if (tab.Missing) tab.Missing = false; // ha vuelto a aparecer (o la pestaña abre otro archivo)
            string dir = Path.GetDirectoryName(path);
            lastDir = dir;
            // URL virtual de la pestaña = ruta desde la raíz de la unidad (o recurso compartido), para que
            // funcionen rutas relativas como ../img.png. Solo se sirven imágenes (OnImageRequested).
            string root = Path.GetPathRoot(path);
            tab.Root = root;
            if (!SamePath(tab.Path, path))
            {
                tab.Path = path;
                Watch(tab);
            }
            // Con cambios sin guardar la página conserva los del usuario: la base del aviso de sobrescritura
            // no se mueve hasta que el usuario resuelve el conflicto (mensaje "acceptDisk").
            bool keepBase = keepScroll && unsaved.Contains(tab.Id);
            if (!keepBase) tab.Enc = enc;
            SetStamp(tab, !keepBase);
            if (!keepScroll) AddRecent(path);
            PostDoc(tab, path, text, keepScroll, hash, activate);
        }

        void PostDoc(Tab tab, string path, string text, bool keepScroll, string hash, bool activate)
        {
            string dir = Path.GetDirectoryName(path), root = tab.Root;
            var segs = new List<string>();
            foreach (string s in dir.Substring(root.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries))
                segs.Add(Uri.EscapeDataString(s));
            string baseUrl = "https://" + tab.Host + "/" + string.Join("/", segs.ToArray()) + (segs.Count > 0 ? "/" : "");

            var data = new Dictionary<string, object>();
            data["type"] = "doc";
            data["tab"] = tab.Id;
            data["base"] = baseUrl;
            data["name"] = Path.GetFileName(path);
            data["path"] = path;
            data["dir"] = dir;
            data["text"] = text;
            data["keepScroll"] = keepScroll;
            data["canBack"] = tab.History.Count > 0;
            data["hash"] = hash ?? "";
            data["activate"] = activate;
            data["missing"] = tab.Missing;
            Post(data);
        }

        // ---------- archivos que ya no existen ----------
        // Como en Notepad++: la pestaña se queda con su texto, el nombre se pinta en rojo y se pregunta
        // una sola vez (con la ventana delante) si se mantiene abierta. Guardar vuelve a crear el archivo.
        readonly List<Tab> goneQueue = new List<Tab>();
        bool showingMissing;

        void SetMissing(Tab tab, bool missing)
        {
            tab.Missing = missing;
            Post(new Dictionary<string, object> { { "type", "missing" }, { "tab", tab.Id }, { "missing", missing } });
        }

        void ReportMissing(List<Tab> gone)
        {
            foreach (Tab t in gone)
            {
                if (!t.Missing) SetMissing(t, true);
                if (!goneQueue.Contains(t)) goneQueue.Add(t);
            }
            if (Form.ActiveForm == this) BeginInvoke((Action)ShowMissing);
        }

        void ShowMissing()
        {
            if (showingMissing) return;
            showingMissing = true;
            try
            {
                while (goneQueue.Count > 0)
                {
                    var list = goneQueue.FindAll(t => tabs.ContainsKey(t.Id) && t.Missing);
                    goneQueue.Clear();
                    if (list.Count == 0) break;
                    bool anyUnsaved = list.Exists(t => unsaved.Contains(t.Id));
                    var sb = new StringBuilder();
                    if (list.Count == 1)
                        sb.Append("«" + DisplayName(list[0]) + "» ya no existe en el disco.\n\n" + list[0].Path +
                            "\n\n¿Mantenerlo abierto en el lector?");
                    else
                    {
                        sb.Append("Estos documentos ya no existen en el disco:\n");
                        foreach (Tab t in list) sb.Append("\n•  " + t.Path);
                        sb.Append("\n\n¿Mantenerlos abiertos en el lector?");
                    }
                    sb.Append(anyUnsaved
                        ? "\n\nLos que tienen cambios sin guardar se mantienen siempre. Al guardar, el archivo se vuelve a crear."
                        : "\n\nAl guardar, el archivo se vuelve a crear.");
                    var r = MessageBox.Show(this, sb.ToString(), "Lector MD", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                    if (r != DialogResult.No) continue;
                    foreach (Tab t in list)
                        if (tabs.ContainsKey(t.Id) && t.Missing && !unsaved.Contains(t.Id))
                            Post(new Dictionary<string, object> { { "type", "closeTabNow" }, { "tab", t.Id } });
                }
            }
            finally { showingMissing = false; }
        }

        // Pestaña de la sesión cuyo archivo ya no está: se abre vacía, marcada y vigilando por si vuelve.
        void OpenMissing(Tab tab, string path, bool activate)
        {
            tab.Path = path;
            tab.Root = Path.GetPathRoot(path);
            tab.Missing = true;
            Watch(tab);
            PostDoc(tab, path, "", false, null, activate);
        }

        // ---------- recientes ----------
        void LoadRecent()
        {
            if (recent != null) return;
            recent = new List<string>();
            try
            {
                if (!File.Exists(RecentFile)) return;
                foreach (string l in File.ReadAllLines(RecentFile, Encoding.UTF8))
                {
                    string p = l.Trim();
                    if (p.Length > 0 && Path.IsPathRooted(p) && IsMarkdown(p) && recent.Count < MaxRecent &&
                        !recent.Exists(r => SamePath(r, p)))
                        recent.Add(p);
                }
            }
            catch { }
        }

        void SaveRecent()
        {
            try
            {
                Directory.CreateDirectory(DataDir);
                File.WriteAllLines(RecentFile, recent.ToArray(), new UTF8Encoding(false));
            }
            catch { }
        }

        void AddRecent(string path)
        {
            LoadRecent();
            if (recent.Count > 0 && SamePath(recent[0], path)) return;
            recent.RemoveAll(r => SamePath(r, path));
            recent.Insert(0, path);
            if (recent.Count > MaxRecent) recent.RemoveRange(MaxRecent, recent.Count - MaxRecent);
            SaveRecent();
            SendRecent();
        }

        int recentReq;
        void SendRecent()
        {
            if (!ready) return;
            LoadRecent();
            var list = recent.ToArray();
            int req = ++recentReq;
            // Comprobar si existen toca el disco (o una unidad de red desconectada): fuera del hilo de la ventana.
            Task.Run(() =>
            {
                var items = new List<object>();
                foreach (string p in list)
                {
                    bool ok;
                    try { ok = p.StartsWith(@"\\") || File.Exists(p); } catch { ok = false; }
                    if (!ok) continue;
                    items.Add(new Dictionary<string, object> {
                        { "path", p }, { "name", Path.GetFileName(p) },
                        { "dir", Path.GetFileName(Path.GetDirectoryName(p)) ?? "" } });
                }
                return items;
            }).ContinueWith(t =>
            {
                if (req != recentReq || t.Status != TaskStatus.RanToCompletion || IsDisposed) return;
                Post(new Dictionary<string, object> { { "type", "recent" }, { "items", t.Result } });
            }, TaskScheduler.FromCurrentSynchronizationContext());
        }

        void CloseTab(Tab tab)
        {
            tabs.Remove(tab.Id);
            dirty.Remove(tab.Id);
            unsaved.Remove(tab.Id);
            if (tab.Watcher != null) { tab.Watcher.EnableRaisingEvents = false; tab.Watcher.Dispose(); }
            if (active == tab) active = null;
        }

        static bool SamePath(string a, string b)
        {
            return a != null && b != null && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        const long MaxFileBytes = 8L * 1024 * 1024;

        static string ReadText(string path, out Encoding enc)
        {
            byte[] bytes;
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (fs.Length > MaxFileBytes)
                    throw new InvalidDataException("El archivo supera 8 MB; no parece un documento Markdown.");
                bytes = new byte[fs.Length];
                int read = 0, n;
                while (read < bytes.Length && (n = fs.Read(bytes, read, bytes.Length - read)) > 0) read += n;
                if (read < bytes.Length) Array.Resize(ref bytes, read);
            }
            if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) { enc = Encoding.Unicode; return enc.GetString(bytes, 2, bytes.Length - 2); }
            if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) { enc = Encoding.BigEndianUnicode; return enc.GetString(bytes, 2, bytes.Length - 2); }
            bool bom = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF;
            int start = bom ? 3 : 0;
            enc = new UTF8Encoding(bom);
            try { return new UTF8Encoding(false, true).GetString(bytes, start, bytes.Length - start); }
            catch (DecoderFallbackException) { enc = Encoding.Default; return enc.GetString(bytes); }
        }

        void Watch(Tab tab)
        {
            if (tab.Watcher != null) { tab.Watcher.EnableRaisingEvents = false; tab.Watcher.Dispose(); tab.Watcher = null; }
            try
            {
                var w = new FileSystemWatcher(Path.GetDirectoryName(tab.Path), Path.GetFileName(tab.Path));
                w.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName;
                w.SynchronizingObject = this;
                int id = tab.Id;
                FileSystemEventHandler h = delegate { dirty.Add(id); reloadTimer.Stop(); reloadTimer.Start(); };
                w.Changed += h;
                w.Created += h;
                w.Deleted += h;
                w.Renamed += delegate { dirty.Add(id); reloadTimer.Stop(); reloadTimer.Start(); };
                w.EnableRaisingEvents = true;
                tab.Watcher = w;
            }
            catch { }
        }

        void HandleLink(Tab tab, string href, bool newTab)
        {
            if (string.IsNullOrEmpty(href)) return;
            Uri uri;
            if (!Uri.TryCreate(href, UriKind.Absolute, out uri)) return;

            if (tab != null && tab.Root != null && uri.Host.Equals(tab.Host, StringComparison.OrdinalIgnoreCase))
            {
                string local = ResolveInRoot(tab.Root, uri.AbsolutePath);
                if (local == null) return;
                string hash = uri.Fragment.Length > 1 ? Uri.UnescapeDataString(uri.Fragment.Substring(1)) : null;
                if (IsMarkdown(local)) { OpenPath(local, newTab ? null : tab, hash); return; }
                if (Directory.Exists(local)) { Explorer("\"" + local + "\""); return; }
                if (!File.Exists(local)) return;
                // Un enlace nunca ejecuta nada: solo se abren tipos inofensivos; el resto se muestra en el Explorador.
                if (SafeToOpen(local)) ShellOpen(local); else Explorer("/select,\"" + local + "\"");
                return;
            }
            if (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeMailto)
                ShellOpen(uri.AbsoluteUri);
        }

        // Convierte la ruta de la URL virtual en ruta local, sin permitir salir de la raíz
        // (ni saltar a otra unidad o a un recurso de red \\servidor).
        static string ResolveInRoot(string root, string urlPath)
        {
            try
            {
                string rel = Uri.UnescapeDataString(urlPath).TrimStart('/').Replace('/', '\\');
                if (rel.IndexOf(':') >= 0 || rel.StartsWith("\\")) return null;
                string full = Path.GetFullPath(Path.Combine(root, rel));
                string prefix = root.TrimEnd('\\') + "\\";
                if (!(full + "\\").StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return null;
                return HasSymlink(full, prefix) ? null : full;
            }
            catch { return null; }
        }

        // ¿Algún tramo de la ruta (bajo la raíz) es un enlace simbólico? Podría apuntar a \\servidor.
        // Las uniones (junctions) y los marcadores de OneDrive se permiten: no pueden saltar a la red.
        const uint ReparseTagSymlink = 0xA000000C;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WIN32_FIND_DATA
        {
            public uint dwFileAttributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime, ftLastAccessTime, ftLastWriteTime;
            public uint nFileSizeHigh, nFileSizeLow, dwReserved0, dwReserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string cFileName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string cAlternateFileName;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr FindFirstFile(string name, out WIN32_FIND_DATA data);
        [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr h);

        // Se recorre de la raíz hacia la hoja: cada consulta solo atraviesa tramos ya comprobados,
        // así que la propia comprobación nunca sigue un enlace hacia la red. Ante cualquier error: inseguro.
        static bool HasSymlink(string full, string rootPrefix)
        {
            string cur = rootPrefix.TrimEnd('\\');
            foreach (string part in full.Substring(rootPrefix.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (part.IndexOfAny(new[] { '*', '?' }) >= 0) return true; // FindFirstFile los trataría como comodines
                cur += "\\" + part;
                WIN32_FIND_DATA d;
                IntPtr h = FindFirstFile(cur, out d);
                if (h == new IntPtr(-1)) return true;
                FindClose(h);
                if ((d.dwFileAttributes & (uint)FileAttributes.ReparsePoint) != 0 && d.dwReserved0 == ReparseTagSymlink)
                    return true;
            }
            return false;
        }

        static bool IsSymlink(string path)
        {
            WIN32_FIND_DATA d;
            IntPtr h = FindFirstFile(path.TrimEnd('\\'), out d);
            if (h == new IntPtr(-1)) return true; // ante la duda, no se sigue
            FindClose(h);
            return d.dwReserved0 == ReparseTagSymlink;
        }

        static readonly HashSet<string> SafeExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp" };

        static bool SafeToOpen(string path) { return SafeExtensions.Contains(Path.GetExtension(path) ?? ""); }

        static void Explorer(string args)
        {
            try { Process.Start("explorer.exe", args); } catch { }
        }

        static void ShellOpen(string target)
        {
            try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
        }

        static bool IsMarkdown(string path)
        {
            string ext = (Path.GetExtension(path) ?? "").ToLowerInvariant();
            return ext == ".md" || ext == ".markdown" || ext == ".mdown" || ext == ".mkd" || ext == ".mkdn" || ext == ".txt";
        }

        // ---------- ventana ----------
        static bool SystemIsDark()
        {
            try
            {
                object v = Microsoft.Win32.Registry.GetValue(
                    @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1);
                return v is int && (int)v == 0;
            }
            catch { return false; }
        }

        // ---------- la barra de título nunca por encima del borde superior ----------
        // Con ella fuera de la pantalla la ventana no se puede arrastrar. Se corrige antes de que se mueva
        // (arrastre, Windows recolocándola, otro programa) y al cambiar la disposición de monitores.
        const int WM_WINDOWPOSCHANGING = 0x0046;
        const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002;

        [StructLayout(LayoutKind.Sequential)]
        struct WINDOWPOS { public IntPtr hwnd, hwndInsertAfter; public int x, y, cx, cy; public uint flags; }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_WINDOWPOSCHANGING && m.LParam != IntPtr.Zero && !IsZoomed(Handle) && !IsIconic(Handle))
            {
                var wp = (WINDOWPOS)Marshal.PtrToStructure(m.LParam, typeof(WINDOWPOS));
                if ((wp.flags & SWP_NOMOVE) == 0)
                {
                    bool sized = (wp.flags & SWP_NOSIZE) == 0;
                    int y = SafeTop(new Rectangle(wp.x, wp.y, sized ? wp.cx : Width, sized ? wp.cy : Height));
                    if (y != wp.y) { wp.y = y; Marshal.StructureToPtr(wp, m.LParam, false); }
                }
            }
            base.WndProc(ref m);
        }

        // El borde superior (en el centro de la ventana) debe caer dentro del área de trabajo de algún monitor;
        // si no, se baja hasta el borde superior del monitor que más la contiene. Solo se corrige hacia abajo.
        static int SafeTop(Rectangle r)
        {
            var top = new Point(r.X + r.Width / 2, r.Y);
            foreach (Screen s in Screen.AllScreens) if (s.WorkingArea.Contains(top)) return r.Y;
            Rectangle wa = Screen.FromRectangle(r).WorkingArea;
            return r.Y < wa.Top ? wa.Top : r.Y;
        }

        void KeepTitleOnScreen()
        {
            if (IsDisposed || WindowState != FormWindowState.Normal) return;
            int y = SafeTop(Bounds);
            if (y != Top) Top = y;
        }

        void SetDarkTitle(bool dark)
        {
            if (!IsHandleCreated) return;
            int v = dark ? 1 : 0;
            try { DwmSetWindowAttribute(Handle, 20, ref v, 4); } catch { }
            BackColor = dark ? Color.FromArgb(27, 29, 33) : Color.FromArgb(251, 251, 250);
            if (web != null) web.DefaultBackgroundColor = BackColor;
        }

        // ---------- sesión: los documentos abiertos al cerrar se reabren al arrancar ----------
        // session.txt: 1.ª línea, posición de la pestaña activa; después, una ruta por línea en el orden visible.
        void SaveSession()
        {
            try
            {
                var ids = new List<int>(tabs.Keys);
                ids.Sort((x, y) => OrderKey(x).CompareTo(OrderKey(y)));
                var lines = new List<string> { "-1" };
                foreach (int id in ids)
                {
                    Tab t = tabs[id];
                    if (t.Path == null) continue; // las pestañas sin guardar no tienen archivo que reabrir
                    if (t == active) lines[0] = (lines.Count - 1).ToString();
                    lines.Add(t.Path);
                }
                Directory.CreateDirectory(DataDir);
                File.WriteAllLines(SessionFile, lines.ToArray(), new UTF8Encoding(false));
            }
            catch { }
        }

        void RestoreSession(bool activateSaved)
        {
            string[] lines;
            try { if (!File.Exists(SessionFile)) return; lines = File.ReadAllLines(SessionFile, Encoding.UTF8); }
            catch { return; }
            if (lines.Length < 2) return;
            int saved;
            if (!int.TryParse(lines[0], out saved)) saved = -1;
            string activePath = saved >= 0 && saved + 1 < lines.Length ? lines[saved + 1].Trim() : null;
            var paths = new List<string>();
            for (int i = 1; i < lines.Length; i++)
            {
                string p = lines[i].Trim();
                // Solo rutas absolutas de Markdown; las que ya no existen se abren marcadas y se avisa.
                if (p.Length == 0 || !Path.IsPathRooted(p) || !IsMarkdown(p) || paths.Exists(x => SamePath(x, p))) continue;
                try { Path.GetFullPath(p); } catch { continue; }
                paths.Add(p);
            }
            if (paths.Count == 0) return;
            int activeIdx = -1; // con archivos en la línea de órdenes, se activa el último de ellos, no la sesión
            if (activateSaved) activeIdx = Math.Max(0, paths.FindIndex(x => SamePath(x, activePath)));
            // Reabrir no cuenta como abrir: la lista de recientes se queda como estaba.
            LoadRecent();
            var keep = new List<string>(recent);
            var gone = new List<Tab>();
            for (int i = 0; i < paths.Count; i++)
            {
                var t = new Tab { Id = nextId++ };
                tabs[t.Id] = t;
                bool exists;
                try { exists = File.Exists(paths[i]); } catch { exists = false; }
                if (exists) LoadIntoTab(t, paths[i], false, null, i == activeIdx);
                else { OpenMissing(t, paths[i], i == activeIdx); gone.Add(t); }
            }
            recent = keep;
            SaveRecent();
            if (gone.Count > 0) ReportMissing(gone);
        }

        void RestoreWindow()
        {
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(1000, 820);
            try
            {
                if (!File.Exists(WindowFile)) return;
                string[] p = File.ReadAllText(WindowFile).Split(',');
                var r = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
                bool visible = false;
                foreach (Screen s in Screen.AllScreens) if (s.WorkingArea.IntersectsWith(r)) visible = true;
                if (!visible || r.Width < 300 || r.Height < 200) return;
                // Tocar una pantalla no basta: si la barra de título queda fuera (otra disposición de monitores,
                // otra resolución, el portátil sin la base), la ventana no se puede mover. Se encaja entera en el
                // área de trabajo del monitor que más la contiene.
                Rectangle wa = Screen.FromRectangle(r).WorkingArea;
                r.Width = Math.Min(r.Width, wa.Width);
                r.Height = Math.Min(r.Height, wa.Height);
                r.X = Math.Max(wa.Left, Math.Min(r.X, wa.Right - r.Width));
                r.Y = Math.Max(wa.Top, Math.Min(r.Y, wa.Bottom - r.Height));
                StartPosition = FormStartPosition.Manual;
                Bounds = r;
                if (p.Length > 4 && p[4] == "1") WindowState = FormWindowState.Maximized;
            }
            catch { }
        }

        void SaveWindow()
        {
            try
            {
                Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                File.WriteAllText(WindowFile, r.X + "," + r.Y + "," + r.Width + "," + r.Height + "," +
                    (WindowState == FormWindowState.Maximized ? "1" : "0"));
            }
            catch { }
        }
    }
}

