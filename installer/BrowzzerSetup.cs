using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Browzzer Setup")]
[assembly: AssemblyProduct("Browzzer")]
[assembly: AssemblyVersion("1.2.2.0")]

namespace BrowzzerInstaller
{
    public sealed class SetupForm : Form
    {
        private const string DefaultDownloadUrl =
            "https://github.com/isthatnkhl-byte/browzzer/releases/latest/download/Browzzer-win32-x64.zip";
        private const string AppDisplayName = "Browzzer";
        private const string AppVersion = "1.2.2";

        private Panel headerPanel;
        private Panel optionsPanel;
        private Panel progressPanel;
        private TextBox pathBox;
        private Button browseBtn;
        private CheckBox desktopChk;
        private CheckBox startMenuChk;
        private CheckBox defaultPermsChk;
        private CheckBox autoLaunchChk;
        private Button localZipBtn;
        private Label sourceHintLbl;
        private Button installBtn;

        private Label statusTitleLbl;
        private Label statusSubLbl;
        private ProgressBar progressBar;
        private TextBox logBox;
        private Button actionDoneBtn;
        private Button closeBtn;

        private string customZipPath = "";
        private string installedExePath = "";
        private bool isInstalling = false;

        [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

        public SetupForm()
        {
            Text = "Browzzer Setup";
            ClientSize = new Size(620, 480);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(247, 245, 240);
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            BuildHeader();
            BuildOptionsPanel();
            BuildProgressPanel();
            DetectSiblingZip();
        }

        private void BuildHeader()
        {
            headerPanel = new Panel
            {
                Dock = DockStyle.Top,
                Height = 86,
                BackColor = Color.FromArgb(245, 239, 226),
            };
            headerPanel.Paint += (s, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                // Cream Bz emblem box
                var rect = new RectangleF(20, 17, 50, 50);
                using (var path = RoundedRect(rect, 11))
                using (var fill = new SolidBrush(Color.FromArgb(245, 239, 226)))
                using (var pen = new Pen(Color.FromArgb(209, 198, 175), 1.4f))
                {
                    e.Graphics.FillPath(fill, path);
                    e.Graphics.DrawPath(pen, path);
                }

                string[] glyph = {
                    "######.......",
                    "##...##......",
                    "##...##......",
                    "##...##......",
                    "######..#####",
                    "##...##...##.",
                    "##...##..##..",
                    "##...##.##...",
                    "######..#####"
                };
                using (var blk = new SolidBrush(Color.FromArgb(17, 17, 17)))
                {
                    float cw = 32f / 13f;
                    float ch = 26f / 9f;
                    for (int r = 0; r < glyph.Length; r++)
                    {
                        for (int c = 0; c < glyph[r].Length; c++)
                        {
                            if (glyph[r][c] == '#')
                            {
                                e.Graphics.FillRectangle(blk, 29f + c * cw, 29f + r * ch, cw + 0.35f, ch + 0.35f);
                            }
                        }
                    }
                }
                using (var div = new Pen(Color.FromArgb(221, 211, 190), 1))
                {
                    e.Graphics.DrawLine(div, 0, headerPanel.Height - 1, headerPanel.Width, headerPanel.Height - 1);
                }
            };

            var titleLbl = new Label
            {
                Text = "Install Browzzer",
                Location = new Point(84, 18),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 15f, FontStyle.Bold),
                ForeColor = Color.FromArgb(17, 17, 17),
                BackColor = Color.Transparent,
            };
            var subLbl = new Label
            {
                Text = "Downloads & installs Browzzer cleanly with workspace isolation, shortcuts, and link permissions.",
                Location = new Point(85, 48),
                Size = new Size(515, 24),
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(75, 72, 66),
                BackColor = Color.Transparent,
            };
            headerPanel.Controls.Add(titleLbl);
            headerPanel.Controls.Add(subLbl);
            Controls.Add(headerPanel);
        }

        private void BuildOptionsPanel()
        {
            optionsPanel = new Panel
            {
                Location = new Point(0, 86),
                Size = new Size(620, 394),
                BackColor = Color.FromArgb(247, 245, 240),
            };

            var locLabel = new Label
            {
                Text = "Choose where to install Browzzer:",
                Location = new Point(24, 20),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            var defaultInstallDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "Browzzer");

            pathBox = new TextBox
            {
                Location = new Point(24, 46),
                Size = new Size(462, 26),
                Text = defaultInstallDir,
                Font = new Font("Segoe UI", 9.5f),
            };

            browseBtn = new Button
            {
                Text = "Browse...",
                Location = new Point(496, 44),
                Size = new Size(100, 28),
                FlatStyle = FlatStyle.System,
                Cursor = Cursors.Hand,
            };
            browseBtn.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "Select folder where Browzzer should be installed";
                    dlg.SelectedPath = pathBox.Text;
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                    {
                        var chosen = dlg.SelectedPath.Trim();
                        if (!chosen.EndsWith("Browzzer", StringComparison.OrdinalIgnoreCase))
                        {
                            chosen = Path.Combine(chosen, "Browzzer");
                        }
                        pathBox.Text = chosen;
                    }
                }
            };

            var optGroupLabel = new Label
            {
                Text = "Setup preferences & permissions:",
                Location = new Point(24, 92),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            desktopChk = new CheckBox
            {
                Text = "Create a Desktop shortcut icon for Browzzer",
                Location = new Point(26, 120),
                Size = new Size(560, 24),
                Checked = true,
            };

            startMenuChk = new CheckBox
            {
                Text = "Create a Start Menu shortcut and register in Windows Installed Apps",
                Location = new Point(26, 148),
                Size = new Size(560, 24),
                Checked = true,
            };

            defaultPermsChk = new CheckBox
            {
                Text = "Grant browser permissions & register links/files (http, https, .html, .pdf)",
                Location = new Point(26, 176),
                Size = new Size(560, 24),
                Checked = true,
            };

            autoLaunchChk = new CheckBox
            {
                Text = "Start Browzzer automatically when installation finishes",
                Location = new Point(26, 204),
                Size = new Size(560, 24),
                Checked = true,
            };

            sourceHintLbl = new Label
            {
                Text = "Installer will download the latest Browzzer package automatically (~130 MB).",
                Location = new Point(24, 248),
                Size = new Size(572, 22),
                Font = new Font("Segoe UI", 8.8f),
                ForeColor = Color.FromArgb(85, 85, 92),
            };

            localZipBtn = new Button
            {
                Text = "Select offline .zip package...",
                Location = new Point(24, 336),
                Size = new Size(190, 34),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            localZipBtn.Click += (s, e) => PickLocalZip();

            installBtn = new Button
            {
                Text = "Install Browzzer",
                Location = new Point(436, 334),
                Size = new Size(160, 38),
                BackColor = Color.FromArgb(17, 17, 17),
                ForeColor = Color.FromArgb(245, 239, 226),
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 10f, FontStyle.Bold),
                Cursor = Cursors.Hand,
            };
            installBtn.FlatAppearance.BorderSize = 0;
            installBtn.Click += async (s, e) => await StartInstallationAsync();

            optionsPanel.Controls.AddRange(new Control[]
            {
                locLabel, pathBox, browseBtn,
                optGroupLabel, desktopChk, startMenuChk, defaultPermsChk, autoLaunchChk,
                sourceHintLbl, localZipBtn, installBtn
            });
            Controls.Add(optionsPanel);
        }

        private void BuildProgressPanel()
        {
            progressPanel = new Panel
            {
                Location = new Point(0, 86),
                Size = new Size(620, 394),
                BackColor = Color.FromArgb(247, 245, 240),
                Visible = false,
            };

            statusTitleLbl = new Label
            {
                Text = "Preparing installation...",
                Location = new Point(24, 20),
                Size = new Size(572, 26),
                Font = new Font("Segoe UI Semibold", 11.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(17, 17, 17),
            };

            statusSubLbl = new Label
            {
                Text = "Please keep this window open while Browzzer and its dependencies install.",
                Location = new Point(24, 48),
                Size = new Size(572, 20),
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(82, 82, 91),
            };

            progressBar = new ProgressBar
            {
                Location = new Point(24, 76),
                Size = new Size(572, 22),
                Minimum = 0,
                Maximum = 100,
                Style = ProgressBarStyle.Continuous,
            };

            logBox = new TextBox
            {
                Location = new Point(24, 112),
                Size = new Size(572, 208),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(18, 20, 24),
                ForeColor = Color.FromArgb(224, 232, 226),
                Font = new Font("Consolas", 8.8f),
                BorderStyle = BorderStyle.FixedSingle,
            };

            actionDoneBtn = new Button
            {
                Text = "Launch Browzzer",
                Location = new Point(342, 336),
                Size = new Size(146, 36),
                BackColor = Color.FromArgb(17, 17, 17),
                ForeColor = Color.FromArgb(245, 239, 226),
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                Visible = false,
                Cursor = Cursors.Hand,
            };
            actionDoneBtn.FlatAppearance.BorderSize = 0;
            actionDoneBtn.Click += (s, e) => LaunchInstalledAppAndExit();

            closeBtn = new Button
            {
                Text = "Cancel",
                Location = new Point(498, 336),
                Size = new Size(98, 36),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            closeBtn.Click += (s, e) =>
            {
                if (!isInstalling)
                {
                    Close();
                }
            };

            progressPanel.Controls.AddRange(new Control[]
            {
                statusTitleLbl, statusSubLbl, progressBar, logBox, actionDoneBtn, closeBtn
            });
            Controls.Add(progressPanel);
        }

        private void DetectSiblingZip()
        {
            try
            {
                var exeDir = Path.GetDirectoryName(Application.ExecutablePath) ?? "";
                var sibling = Path.Combine(exeDir, "Browzzer-win32-x64.zip");
                if (File.Exists(sibling))
                {
                    customZipPath = sibling;
                    sourceHintLbl.Text = "Offline package detected next to installer: Browzzer-win32-x64.zip";
                }
            }
            catch { }
        }

        private void PickLocalZip()
        {
            using (var ofd = new OpenFileDialog())
            {
                ofd.Title = "Choose Browzzer Release ZIP Archive";
                ofd.Filter = "Browzzer ZIP Archive (*.zip)|*.zip|All files (*.*)|*.*";
                if (ofd.ShowDialog(this) == DialogResult.OK && File.Exists(ofd.FileName))
                {
                    customZipPath = ofd.FileName;
                    sourceHintLbl.Text = "Selected local package: " + Path.GetFileName(customZipPath);
                }
            }
        }

        private void LogLine(string message)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(LogLine), message);
                return;
            }
            string stamp = DateTime.Now.ToString("HH:mm:ss");
            logBox.AppendText("[" + stamp + "] " + message + Environment.NewLine);
        }

        private void SetProgress(int pct, string title, string sub = null)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<int, string, string>(SetProgress), pct, title, sub);
                return;
            }
            progressBar.Value = Math.Max(0, Math.Min(100, pct));
            if (!string.IsNullOrEmpty(title)) statusTitleLbl.Text = title;
            if (sub != null) statusSubLbl.Text = sub;
        }

        private async Task StartInstallationAsync()
        {
            string targetDir = (pathBox.Text ?? "").Trim();
            if (string.IsNullOrWhiteSpace(targetDir))
            {
                MessageBox.Show(this, "Please select a valid installation folder.", "Browzzer Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            isInstalling = true;
            optionsPanel.Visible = false;
            progressPanel.Visible = true;
            closeBtn.Enabled = false;
            actionDoneBtn.Visible = false;
            logBox.Clear();

            string tempZip = Path.Combine(Path.GetTempPath(), "browzzer-setup-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".zip");
            string extractTemp = Path.Combine(Path.GetTempPath(), "browzzer-extract-" + Guid.NewGuid().ToString("N").Substring(0, 8));

            try
            {
                SetProgress(4, "Preparing install directory...", targetDir);
                LogLine("Install destination: " + targetDir);
                Directory.CreateDirectory(targetDir);

                foreach (var proc in Process.GetProcessesByName("Browzzer"))
                {
                    try { proc.Kill(); proc.WaitForExit(3000); } catch { }
                }

                string zipToExtract = customZipPath;
                if (string.IsNullOrEmpty(zipToExtract) || !File.Exists(zipToExtract))
                {
                    SetProgress(8, "Downloading Browzzer package...", DefaultDownloadUrl);
                    LogLine("Connecting to release server: " + DefaultDownloadUrl);
                    await DownloadPackageAsync(DefaultDownloadUrl, tempZip);
                    zipToExtract = tempZip;
                }
                else
                {
                    SetProgress(45, "Using local Browzzer package...", Path.GetFileName(zipToExtract));
                    LogLine("Using local archive: " + zipToExtract);
                }

                SetProgress(62, "Extracting browser files and Chromium dependencies...", "Setting up WebView, Widevine, Adblock & runtime libraries");
                LogLine("Extracting package files...");
                await Task.Run(() =>
                {
                    if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true);
                    ZipFile.ExtractToDirectory(zipToExtract, extractTemp);

                    string sourceRoot = extractTemp;
                    string directExe = Path.Combine(extractTemp, "Browzzer.exe");
                    if (!File.Exists(directExe))
                    {
                        var nestedExe = Directory.GetFiles(extractTemp, "Browzzer.exe", SearchOption.AllDirectories);
                        if (nestedExe.Length > 0)
                        {
                            sourceRoot = Path.GetDirectoryName(nestedExe[0]);
                        }
                    }

                    if (!File.Exists(Path.Combine(sourceRoot, "Browzzer.exe")))
                    {
                        throw new InvalidOperationException("Archive does not contain Browzzer.exe.");
                    }

                    CopyDirectoryOverwrite(sourceRoot, targetDir);
                });
                LogLine("Extracted Browzzer binaries and dependencies cleanly.");

                installedExePath = Path.Combine(targetDir, "Browzzer.exe");
                string icoPath = Path.Combine(targetDir, "resources", "app.asar.unpacked", "assets", "browzzer.ico");
                if (!File.Exists(icoPath))
                {
                    icoPath = installedExePath;
                }

                SetProgress(84, "Creating shortcuts & uninstaller...", "");
                string desktopLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "Browzzer.lnk");
                if (desktopChk.Checked)
                {
                    CreateShortcut(desktopLnk, installedExePath, targetDir, icoPath);
                    LogLine("Created Desktop shortcut: " + desktopLnk);
                }

                string startMenuLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "Browzzer.lnk");
                if (startMenuChk.Checked)
                {
                    CreateShortcut(startMenuLnk, installedExePath, targetDir, icoPath);
                    WriteUninstallerAndRegistry(targetDir, installedExePath, desktopLnk, startMenuLnk);
                    LogLine("Created Start Menu shortcut & Windows Installed Apps entry.");
                }

                if (defaultPermsChk.Checked)
                {
                    SetProgress(93, "Configuring browser link & file permissions...", "Registering http, https, .html, .pdf capabilities");
                    RegisterDefaultCapabilities(installedExePath);
                    LogLine("Registered Windows protocol & file associations (http, https, .html, .htm, .pdf).");
                }

                try { SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }
                SetProgress(100, "Browzzer is installed and ready!", "Installation completed cleanly.");
                LogLine("Setup finished successfully.");

                isInstalling = false;
                closeBtn.Enabled = true;
                closeBtn.Text = "Finish";
                actionDoneBtn.Visible = true;

                if (autoLaunchChk.Checked && File.Exists(installedExePath))
                {
                    await Task.Delay(700);
                    LaunchInstalledAppAndExit();
                }
            }
            catch (Exception ex)
            {
                isInstalling = false;
                closeBtn.Enabled = true;
                closeBtn.Text = "Close";
                SetProgress(0, "Installation did not complete", ex.Message);
                LogLine("ERROR: " + ex.Message);

                var res = MessageBox.Show(
                    this,
                    "Setup could not download or extract the package:\n" + ex.Message + "\n\nWould you like to select a local Browzzer-win32-x64.zip file manually?",
                    "Browzzer Setup",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Error);
                if (res == DialogResult.Yes)
                {
                    optionsPanel.Visible = true;
                    progressPanel.Visible = false;
                    PickLocalZip();
                }
            }
            finally
            {
                try { if (File.Exists(tempZip)) File.Delete(tempZip); } catch { }
                try { if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true); } catch { }
            }
        }

        private async Task DownloadPackageAsync(string url, string destPath)
        {
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)12288;
            }
            catch
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            }
            var tcs = new TaskCompletionSource<bool>();
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "BrowzzerSetup/1.1.0");
                int lastLogged = -10;
                wc.DownloadProgressChanged += (s, ev) =>
                {
                    double mbDone = ev.BytesReceived / (1024.0 * 1024.0);
                    double mbTotal = ev.TotalBytesToReceive > 0 ? ev.TotalBytesToReceive / (1024.0 * 1024.0) : 0;
                    int barPct = 10 + (int)(ev.ProgressPercentage * 0.48);
                    string sub = mbTotal > 0
                        ? string.Format("Downloaded {0:F1} MB of {1:F1} MB ({2}%)", mbDone, mbTotal, ev.ProgressPercentage)
                        : string.Format("Downloaded {0:F1} MB...", mbDone);
                    SetProgress(barPct, "Downloading Browzzer package...", sub);
                    if (ev.ProgressPercentage >= lastLogged + 20)
                    {
                        lastLogged = ev.ProgressPercentage;
                        LogLine("Download progress: " + sub);
                    }
                };
                wc.DownloadFileCompleted += (s, ev) =>
                {
                    if (ev.Error != null) tcs.TrySetException(ev.Error);
                    else tcs.TrySetResult(true);
                };
                wc.DownloadFileAsync(new Uri(url), destPath);
                await tcs.Task;
            }
        }

        private void LaunchInstalledAppAndExit()
        {
            try
            {
                if (!string.IsNullOrEmpty(installedExePath) && File.Exists(installedExePath))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = installedExePath,
                        WorkingDirectory = Path.GetDirectoryName(installedExePath) ?? "",
                        UseShellExecute = true,
                    });
                }
            }
            catch { }
            Close();
        }

        private static void CopyDirectoryOverwrite(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(file));
                File.Copy(file, dest, true);
            }
            foreach (string dir in Directory.GetDirectories(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(dir));
                CopyDirectoryOverwrite(dir, dest);
            }
        }

        private static void CreateShortcut(string lnkPath, string targetExe, string workDir, string iconPath)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(lnkPath) ?? "");
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            object sc = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type scType = sc.GetType();
            scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { targetExe });
            scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { workDir });
            scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { iconPath + ",0" });
            scType.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "Browzzer Desktop Browser" });
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
        }

        private static void RegisterDefaultCapabilities(string exePath)
        {
            string progId = "BrowzzerHTML";
            using (var progKey = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + progId))
            {
                progKey.SetValue("", "Browzzer Document");
                progKey.CreateSubKey("DefaultIcon").SetValue("", "\"" + exePath + "\",0");
                progKey.CreateSubKey(@"shell\open\command").SetValue("", "\"" + exePath + "\" \"%1\"");
            }
            using (var capKey = Registry.CurrentUser.CreateSubKey(@"Software\Clients\StartMenuInternet\Browzzer\Capabilities"))
            {
                capKey.SetValue("ApplicationName", AppDisplayName);
                capKey.SetValue("ApplicationDescription", "Fast workspace-isolated browser powered by Electron & WebContentsView.");
                capKey.SetValue("ApplicationIcon", "\"" + exePath + "\",0");
                using (var urls = capKey.CreateSubKey("URLAssociations"))
                {
                    urls.SetValue("http", progId);
                    urls.SetValue("https", progId);
                }
                using (var files = capKey.CreateSubKey("FileAssociations"))
                {
                    files.SetValue(".html", progId);
                    files.SetValue(".htm", progId);
                    files.SetValue(".pdf", progId);
                    files.SetValue(".svg", progId);
                    files.SetValue(".webp", progId);
                }
            }
            using (var regApps = Registry.CurrentUser.CreateSubKey(@"Software\RegisteredApplications"))
            {
                regApps.SetValue("Browzzer", @"Software\Clients\StartMenuInternet\Browzzer\Capabilities");
            }
        }

        private static void WriteUninstallerAndRegistry(string installDir, string exePath, string desktopLnk, string startMenuLnk)
        {
            string uninstallBat = Path.Combine(installDir, "uninstall-browzzer.cmd");
            string script = string.Join("\r\n", new[]
            {
                "@echo off",
                "taskkill /IM Browzzer.exe /F >nul 2>&1",
                "timeout /t 1 >nul",
                "del /f /q \"" + desktopLnk + "\" >nul 2>&1",
                "del /f /q \"" + startMenuLnk + "\" >nul 2>&1",
                "reg delete \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Browzzer\" /f >nul 2>&1",
                "reg delete \"HKCU\\Software\\Clients\\StartMenuInternet\\Browzzer\" /f >nul 2>&1",
                "reg delete \"HKCU\\Software\\RegisteredApplications\" /v Browzzer /f >nul 2>&1",
                "echo Browzzer shortcuts and registry entries removed. You may delete \"" + installDir + "\" now.",
                "pause"
            });
            File.WriteAllText(uninstallBat, script, Encoding.ASCII);

            using (var uKey = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Browzzer"))
            {
                uKey.SetValue("DisplayName", AppDisplayName);
                uKey.SetValue("DisplayVersion", AppVersion);
                uKey.SetValue("Publisher", AppDisplayName);
                uKey.SetValue("InstallLocation", installDir);
                uKey.SetValue("DisplayIcon", exePath);
                uKey.SetValue("UninstallString", "\"" + uninstallBat + "\"");
                uKey.SetValue("NoModify", 1, RegistryValueKind.DWord);
                uKey.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        private static GraphicsPath RoundedRect(RectangleF bounds, float radius)
        {
            float d = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (isInstalling)
            {
                e.Cancel = true;
                return;
            }
            base.OnFormClosing(e);
        }

        [STAThread]
        public static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
        }
    }
}
