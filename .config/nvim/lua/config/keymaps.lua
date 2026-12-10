-- Keymaps are automatically loaded on the VeryLazy event
-- Default keymaps that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/keymaps.lua
-- Add any additional keymaps here

-- Buffer navigation
vim.keymap.set("n", "<Tab>", ":bnext<CR>", { desc = "Next buffer" })
vim.keymap.set("n", "<S-Tab>", ":bprevious<CR>", { desc = "Previous buffer" })

vim.keymap.set("n", "<C-\\>", function() Snacks.terminal()
end, { desc = "Terminal (Root Dir)" })
vim.keymap.set("t", "<C-\\>", "<cmd>close<cr>", { desc = "Hide Terminal" })
vim.keymap.set("n", "L", "$", { desc = "Go to end of line" })
vim.keymap.set("n", "H", "^", { desc = "Go to beginning of line" })

-- Emmet expand abbreviation in insert mode
vim.keymap.set("i", "<C-e>", "<Plug>(emmet-expand-abbr)", { desc = "Expand Emmet abbreviation" })

-- Nvim 0.13 changed some builtin keys. Keep the pre-0.13 behaviour where it
-- matters for muscle memory.

-- "Q" used to replay the last recorded register; 0.13 makes it add a
-- multicursor (see :h multicursor). Restore the old replay behaviour.
-- Multicursors are still available: <C-LeftMouse> adds one, [count]zq places
-- cursors at the targets of a motion, <C-l> clears them and gQ restores them.
-- Delete this block to get native 0.13 "Q" back.
vim.keymap.set("n", "Q", function()
  local reg = vim.fn.reg_recorded()
  return reg == "" and "" or ("@" .. reg)
end, { expr = true, desc = "Replay last recorded register" })
vim.keymap.set("x", "Q", function()
  -- linewise Visual "Q" = "replay on the selected lines" (pre-0.13 behaviour)
  if vim.fn.mode() == "V" then
    return ":normal! @" .. vim.fn.reg_recorded() .. "<CR>"
  end
  return "Q" -- fall back to the builtin multicursor toggle
end, { silent = true, expr = true, desc = "Replay last recorded register (linewise)" })
