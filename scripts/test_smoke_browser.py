import os
import unittest
from pathlib import Path
from unittest.mock import patch

from smoke_browser import dev_url


class DevAddressTest(unittest.TestCase):
    def test_explicit_port_takes_precedence(self):
        with patch.dict(os.environ, {"VIGIL_DEV_PORT": "4210"}), patch.object(Path, "read_text") as read:
            self.assertEqual(dev_url(), "http://127.0.0.1:4210/")
            read.assert_not_called()

    @patch.dict(os.environ, {"VIGIL_DEV_PORT": ""})
    def test_missing_or_invalid_address_never_falls_back_to_another_worktree(self):
        with patch.object(Path, "read_text", side_effect=FileNotFoundError), self.assertRaises(RuntimeError):
            dev_url()
        for address in ("", "{}", '{"port":true}', '{"port":0}', '{"port":65536}'):
            with self.subTest(address=address), patch.object(Path, "read_text", return_value=address):
                with self.assertRaises(RuntimeError):
                    dev_url()
        with patch.object(Path, "read_text", return_value='{"port":4174}'):
            self.assertEqual(dev_url(), "http://127.0.0.1:4174/")


if __name__ == "__main__":
    unittest.main()
