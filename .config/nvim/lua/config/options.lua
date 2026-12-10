-- Options are automatically loaded before lazy.nvim startup
-- Default options that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/options.lua
-- Add any additional options here

vim.opt.relativenumber = false
vim.g.autoformat = false
vim.g.ai_cmp = false
-- 'autoread' is on by default (and in Nvim 0.13 driven by filesystem watchers),
-- so no need to set it here.
vim.opt.wrap = true          -- Enable soft wrap (LazyVim disables it by default)
vim.opt.breakindent = true   -- Wrapped lines retain indentation ('linebreak' is already a LazyVim default)
-- vim.g.transparent_enabled = true
