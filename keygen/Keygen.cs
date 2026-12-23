using System;
using System.Collections.Generic;
using System.Drawing;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

namespace BrasaKeygen
{
    public class MainForm : Form
    {
        const string Secret = "BRASA::9f2c71e4a0d84b6e::v3";
        const string Alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        const int Unlimited = 0xFFFF;

        readonly TextBox deviceBox = new TextBox();
        readonly NumericUpDown qtyBox = new NumericUpDown();
        readonly ListBox outBox = new ListBox();
        readonly Label deviceCodeLabel = new Label();
        readonly Label statusLabel = new Label();
        readonly TextBox checkBox = new TextBox();
        readonly Label checkResult = new Label();

        public MainForm()
        {
            Text = "BRASA — gerador de chaves";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            ClientSize = new Size(560, 640);
            BackColor = Color.FromArgb(8, 8, 12);
            ForeColor = Color.FromArgb(240, 240, 246);
            Font = new Font("Segoe UI", 9f);

            // logo
            var logo = new Label
            {
                Text = "BRASA.",
                Font = new Font("Segoe UI", 18f, FontStyle.Bold),
                ForeColor = Color.FromArgb(255, 68, 56),
                AutoSize = true,
                Location = new Point(20, 14)
            };
            Controls.Add(logo);

            var sub = new Label
            {
                Text = "chaves vinculadas ao aparelho · HMAC-SHA256",
                ForeColor = Color.FromArgb(140, 140, 160),
                AutoSize = true,
                Location = new Point(20, 48)
            };
            Controls.Add(sub);

            Controls.Add(Caption("código do aparelho", 20, 84));
            deviceBox.Location = new Point(20, 104);
            deviceBox.Width = 300;
            deviceBox.BackColor = Color.FromArgb(16, 16, 22);
            deviceBox.ForeColor = Color.White;
            deviceBox.BorderStyle = BorderStyle.FixedSingle;
            deviceBox.Font = new Font("Consolas", 11f);
            deviceBox.TextChanged += (s, e) => UpdateDeviceCode();
            Controls.Add(deviceBox);

            Controls.Add(Caption("quantidade", 340, 84));
            qtyBox.Location = new Point(340, 104);
            qtyBox.Width = 80;
            qtyBox.Minimum = 1;
            qtyBox.Maximum = 500;
            qtyBox.Value = 1;
            qtyBox.BackColor = Color.FromArgb(16, 16, 22);
            qtyBox.ForeColor = Color.White;
            Controls.Add(qtyBox);

            deviceCodeLabel.Location = new Point(20, 134);
            deviceCodeLabel.AutoSize = true;
            deviceCodeLabel.ForeColor = Color.FromArgb(120, 200, 255);
            deviceCodeLabel.Font = new Font("Consolas", 10f);
            Controls.Add(deviceCodeLabel);

            var gen = new Button
            {
                Text = "GERAR CHAVES",
                Location = new Point(20, 166),
                Size = new Size(240, 42),
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(244, 244, 248),
                ForeColor = Color.FromArgb(10, 10, 16),
                Font = new Font("Segoe UI", 10f, FontStyle.Bold)
            };
            gen.FlatAppearance.BorderSize = 0;
            gen.Click += (s, e) => Generate();
            Controls.Add(gen);

            var copy = new Button
            {
                Text = "COPIAR TODAS",
                Location = new Point(272, 166),
                Size = new Size(148, 42),
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(30, 30, 40),
                ForeColor = Color.White
            };
            copy.FlatAppearance.BorderColor = Color.FromArgb(60, 60, 78);
            copy.Click += (s, e) => CopyAll();
            Controls.Add(copy);

            statusLabel.Location = new Point(20, 214);
            statusLabel.AutoSize = true;
            statusLabel.ForeColor = Color.FromArgb(150, 150, 170);
            Controls.Add(statusLabel);

            outBox.Location = new Point(20, 238);
            outBox.Size = new Size(520, 250);
            outBox.BackColor = Color.FromArgb(12, 12, 18);
            outBox.ForeColor = Color.FromArgb(255, 215, 210);
            outBox.BorderStyle = BorderStyle.FixedSingle;
            outBox.Font = new Font("Consolas", 12f);
            outBox.DoubleClick += (s, e) => CopySelected();
            Controls.Add(outBox);

            var hint = new Label
            {
                Text = "duplo clique numa chave para copiar",
                ForeColor = Color.FromArgb(100, 100, 120),
                AutoSize = true,
                Location = new Point(20, 492)
            };
            Controls.Add(hint);

            Controls.Add(Caption("conferir chave", 20, 522));
            checkBox.Location = new Point(20, 542);
            checkBox.Width = 300;
            checkBox.BackColor = Color.FromArgb(16, 16, 22);
            checkBox.ForeColor = Color.White;
            checkBox.BorderStyle = BorderStyle.FixedSingle;
            checkBox.Font = new Font("Consolas", 11f);
            Controls.Add(checkBox);

            var checkBtn = new Button
            {
                Text = "CONFERIR",
                Location = new Point(332, 540),
                Size = new Size(120, 28),
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(30, 30, 40),
                ForeColor = Color.White
            };
            checkBtn.FlatAppearance.BorderColor = Color.FromArgb(60, 60, 78);
            checkBtn.Click += (s, e) => CheckKey();
            Controls.Add(checkBtn);

            checkResult.Location = new Point(20, 576);
            checkResult.AutoSize = true;
            checkResult.ForeColor = Color.FromArgb(120, 210, 150);
            Controls.Add(checkResult);

            var foot = new Label
            {
                Text = "BRASA · chave válida só no aparelho que gerou o código",
                ForeColor = Color.FromArgb(70, 70, 88),
                AutoSize = true,
                Location = new Point(20, 606)
            };
            Controls.Add(foot);

            UpdateDeviceCode();
        }

        static Label Caption(string text, int x, int y)
        {
            return new Label
            {
                Text = text.ToUpperInvariant(),
                ForeColor = Color.FromArgb(110, 110, 132),
                Font = new Font("Segoe UI", 7.5f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(x, y)
            };
        }

        static byte[] Sha256(string text)
        {
            using (var sha = SHA256.Create())
                return sha.ComputeHash(Encoding.UTF8.GetBytes(text));
        }

        static string NormalizeCode(string code)
        {
            var sb = new System.Text.StringBuilder();
            foreach (var ch in (code ?? "").ToUpperInvariant())
                if (Alphabet.IndexOf(ch) >= 0) sb.Append(ch);
            return sb.ToString();
        }

        static byte[] DeviceBytes(string code)
        {
            var d = Sha256("brasa-code|" + NormalizeCode(code));
            return new byte[] { d[0], d[1] };
        }

        static string DeviceCode(string seed)
        {
            var d = Sha256("brasa|" + seed);
            var code = Base32(d, 0, 5).Substring(0, 8);
            return code.Substring(0, 4) + "-" + code.Substring(4);
        }

        static string Base32(byte[] data, int offset, int count)
        {
            var sb = new StringBuilder();
            int bits = 0;
            long value = 0;

            for (int i = offset; i < offset + count && i < data.Length; i++)
            {
                value = (value << 8) | data[i];
                bits += 8;
                while (bits >= 5)
                {
                    sb.Append(Alphabet[(int)((value >> (bits - 5)) & 31)]);
                    bits -= 5;
                }
            }
            if (bits > 0) sb.Append(Alphabet[(int)((value << (5 - bits)) & 31)]);
            return sb.ToString();
        }

        static string MakeKey(string seed)
        {
            var dev = DeviceBytes(seed);
            var payload = new byte[] { 1, 1, (Unlimited >> 8) & 255, Unlimited & 255, dev[0], dev[1] };

            byte[] mac;
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(Secret)))
                mac = hmac.ComputeHash(payload);

            var full = new byte[9];
            Array.Copy(payload, 0, full, 0, 6);
            Array.Copy(mac, 0, full, 6, 3);

            var code = Base32(full, 0, 9).Substring(0, 15);
            return code.Substring(0, 5) + "-" + code.Substring(5, 5) + "-" + code.Substring(10, 5);
        }

        static bool TryParse(string key, out byte[] payload, out int screens, out bool unlimited)
        {
            payload = null;
            screens = 1;
            unlimited = false;

            if (string.IsNullOrWhiteSpace(key)) return false;

            var clean = new StringBuilder();
            foreach (var ch in key.ToUpperInvariant())
            {
                if (ch == '-') continue;
                if (Alphabet.IndexOf(ch) >= 0) clean.Append(ch);
            }
            if (clean.Length < 15) return false;

            var bytes = FromBase32(clean.ToString());
            if (bytes == null || bytes.Length < 9) return false;

            payload = new byte[6];
            Array.Copy(bytes, 0, payload, 0, 6);

            byte[] mac;
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(Secret)))
                mac = hmac.ComputeHash(payload);

            for (int i = 0; i < 3; i++)
                if (bytes[6 + i] != mac[i]) return false;

            screens = payload[1] == 0 ? 1 : payload[1];
            unlimited = ((payload[2] << 8) | payload[3]) == Unlimited;
            return true;
        }

        static byte[] FromBase32(string text)
        {
            var list = new List<byte>();
            int bits = 0;
            long value = 0;

            foreach (var ch in text)
            {
                int idx = Alphabet.IndexOf(ch);
                if (idx < 0) return null;
                value = (value << 5) | (uint)idx;
                bits += 5;
                if (bits >= 8)
                {
                    list.Add((byte)((value >> (bits - 8)) & 255));
                    bits -= 8;
                }
            }
            return list.ToArray();
        }

        void UpdateDeviceCode()
        {
            var code = NormalizeCode(deviceBox.Text);
            deviceCodeLabel.Text = code.Length == 0
                ? ""
                : (code.Length == 8 ? "código: " + code.Substring(0, 4) + "-" + code.Substring(4) : "código incompleto (" + code.Length + "/8)");
        }

        void Generate()
        {
            var seed = deviceBox.Text.Trim();
            if (string.IsNullOrEmpty(seed))
            {
                statusLabel.Text = "informe o código do aparelho";
                statusLabel.ForeColor = Color.FromArgb(255, 107, 94);
                return;
            }

            int qty = (int)qtyBox.Value;
            outBox.Items.Clear();
            for (int i = 0; i < qty; i++) outBox.Items.Add(MakeKey(seed));

            statusLabel.ForeColor = Color.FromArgb(120, 210, 150);
            var norm = NormalizeCode(seed);
            var pretty = norm.Length == 8 ? norm.Substring(0, 4) + "-" + norm.Substring(4) : norm;
            statusLabel.Text = qty + " chave(s) geradas para " + pretty;
        }

        void CopyAll()
        {
            if (outBox.Items.Count == 0) return;
            var lines = new List<string>();
            foreach (var item in outBox.Items) lines.Add(item.ToString());
            Clipboard.SetText(string.Join(Environment.NewLine, lines));
            statusLabel.ForeColor = Color.FromArgb(150, 150, 170);
            statusLabel.Text = lines.Count + " chaves copiadas";
        }

        void CopySelected()
        {
            if (outBox.SelectedItem == null) return;
            Clipboard.SetText(outBox.SelectedItem.ToString());
            statusLabel.Text = "copiada: " + outBox.SelectedItem;
        }

        void CheckKey()
        {
            byte[] payload;
            int screens;
            bool unlimited;

            if (TryParse(checkBox.Text, out payload, out screens, out unlimited))
            {
                var seed = deviceBox.Text.Trim();
                var match = "";

                if (!string.IsNullOrEmpty(seed))
                {
                    var dev = DeviceBytes(seed);
                    match = (payload[4] == dev[0] && payload[5] == dev[1])
                        ? " · confere com este aparelho"
                        : " · ATENÇÃO: é de outro aparelho";
                }

                checkResult.ForeColor = Color.FromArgb(120, 210, 150);
                checkResult.Text = "válida · " + (unlimited ? "ilimitado" : "limitada") + " · " + screens + " tela(s)" + match;
            }
            else
            {
                checkResult.ForeColor = Color.FromArgb(255, 107, 94);
                checkResult.Text = "inválida (assinatura não confere)";
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            // modo linha de comando: BRASA-Keygen.exe <seed> [qtd] > keys.txt
            if (args.Length >= 1)
            {
                var seed = args[0];
                int qty = 1;
                if (args.Length > 1)
                {
                    int parsed;
                    if (int.TryParse(args[1], out parsed)) qty = parsed;
                }

                var lines = new List<string>();
                for (int i = 0; i < qty; i++) lines.Add(MakeKey(seed));

                var output = string.Join(Environment.NewLine, lines);
                Console.WriteLine(output);
                try
                {
                    System.IO.File.WriteAllText(
                        System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "keys.txt"),
                        "aparelho: " + DeviceCode(seed) + Environment.NewLine + output
                    );
                }
                catch { /* sem permissao de escrita */ }
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
        }
    }
}
