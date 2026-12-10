#!/usr/bin/env python3
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
import zipfile

SCRIPT = pathlib.Path(__file__).with_name("export-private-plugin.py")
spec = importlib.util.spec_from_file_location("export_private_plugin", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class TestExport(unittest.TestCase):
    def test_manifest(self):
        url = "https://cnb-mcp.example.test/mcp"
        files = module.manifests(url)
        auth = files["mcp.json"]["mcpServers"]["cnb"]["extensions"]["com.openai"]["auth"]
        self.assertEqual(auth, {"type": "api_key", "headerScheme": "bearer"})
        self.assertEqual(files["mcp.json"]["mcpServers"]["cnb"]["url"], url)
        self.assertNotIn("headers", files["mcp.json"]["mcpServers"]["cnb"])
    def test_reject_unsafe_url(self):
        for url in ("http://example.test/mcp", "https://secret@example.test/mcp", "https://example.test/mcp?token=secret", "https://example.test/mcp#secret", "https://example.test/admin", "https://example.test/mcp\n", "https://example.test/mcp?", "https://example.test:bad/mcp"):
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    module.manifests(url)
    def test_zip(self):
        with tempfile.TemporaryDirectory() as directory:
            out = pathlib.Path(directory) / "plugin.zip"
            command = [sys.executable, str(SCRIPT), "--url", "https://cnb-mcp.example.test/mcp", "--output", str(out)]
            subprocess.run(command, check=True, capture_output=True)
            with zipfile.ZipFile(out) as archive:
                self.assertEqual(set(archive.namelist()), {"plugin.json","mcp.json"})
                self.assertEqual(json.loads(archive.read("mcp.json")), module.manifests("https://cnb-mcp.example.test/mcp")["mcp.json"])
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
if __name__ == "__main__":
    unittest.main()
