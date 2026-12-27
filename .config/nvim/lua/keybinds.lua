-- =============================================================================
-- Keybinds
-- =============================================================================

-- Exit vim mode with jj
vim.keymap.set('i', 'jj', [[<Esc>]])

-- Exit terminal with esc+esc (it won't work in every terminal, tmux etc).
-- When it does not work, <C-\><C-n> can still be used
vim.keymap.set('t', '<Esc><Esc>', [[<C-\><C-n>]])

-- Disable search highlight on escape pressed
vim.keymap.set('n', '<Esc>', [[<cmd>nohlsearch<CR>]])

-- Ctrl+Del and Ctrl+BS in insert mode
vim.keymap.set('i', '<C-del>', [[<C-o>dw]])
vim.keymap.set('i', '<C-BS>', [[<C-o>db]])

-- Move visual selection up and down
vim.keymap.set('v', 'J', ':m \'>+1<CR>gv=gv')
vim.keymap.set('v', 'K', ':m \'<-2<CR>gv=gv')

vim.keymap.set('n', '<leader>yp', function()
    local path = vim.fn.expand('%:p')
    if path == '' then
        vim.notify('Current buffer has no file path', vim.log.levels.WARN)
        return
    end
    vim.fn.setreg('+', path)
    vim.notify('Copied path: '..path)
end, { desc = '[y]ank [p]ath' })

-- Better movement
vim.keymap.set('n', 'k', [[v:count == 0? 'gk' : 'k']], { expr = true, silent = true })
vim.keymap.set('n', 'j', [[v:count == 0? 'gj' : 'j']], { expr = true, silent = true })
vim.keymap.set('n', '<C-d>', [[<C-d>zz]])
vim.keymap.set('n', '<C-u>', [[<C-u>zz]])
vim.keymap.set('n', 'n', [[nzz]])
vim.keymap.set('n', 'N', [[Nzz]])

-- Indent keeping selection
vim.keymap.set('v', '<', '<gv', { desc = 'Indent left and reselect' })
vim.keymap.set('v', '>', '>gv', { desc = 'Indent right and reselect' })

-- Copy to clipboard
vim.keymap.set('v', '<leader>y', [["+y]],  { desc = 'Copy to system clipboard' })
vim.keymap.set('x', '<leader>p', [["_dP]], { desc = 'Paste without yanking' })
vim.keymap.set({ 'n', 'v' }, '<leader>x', [["_d]], { desc = 'Delete without yanking' })

-- Keybinds to make split navigation easier.
--  Use CTRL+<hjkl> to switch between windows
local tmux = require('tmux')
vim.keymap.set('n', '<C-h>', tmux.move_left,   { desc = 'Move focus left (nvim/tmux)' })
vim.keymap.set('n', '<C-l>', tmux.move_right,  { desc = 'Move focus right (nvim/tmux)' })
vim.keymap.set('n', '<C-j>', tmux.move_bottom, { desc = 'Move focus down (nvim/tmux)' })
vim.keymap.set('n', '<C-k>', tmux.move_top,    { desc = 'Move focus up (nvim/tmux)' })

-- Save and source lua
vim.keymap.set('n', '<leader>xx', [[<cmd>w | so<CR>]], { desc = 'Write and source file' })

-- Diagnostics and compilation

local compile_modes = { 'n', 'v', 'o' }
local has_compile_mode, compile_mode = pcall(require, 'compile-mode')

vim.keymap.set(compile_modes, '<leader>ef', vim.diagnostic.open_float, { desc = 'Show diagnostic [f]loat' })
vim.keymap.set(compile_modes, '<leader>el', vim.diagnostic.setloclist, { desc = 'Move diagnostics to [l]oclist' })

local close_compilation = function() end

if has_compile_mode then
    -- compile-mode parks the cursor in whichever window shows the target buffer
    -- first, which is not always the window the jump started from
    local compile_utils = require('compile-mode.utils')
    if compile_utils._jump_cursor_fix == nil then
        local jump_to_error = compile_utils.jump_to_error
        compile_utils._jump_cursor_fix = function(error, dir, smods)
            local win = vim.api.nvim_get_current_win()
            jump_to_error(error, dir, smods)
            if not vim.api.nvim_win_is_valid(win) then
                return
            end

            local row = error.row and error.row.value or 1
            local col = math.max(0, (error.col and error.col.value or 1) - 1)
            local buf = vim.api.nvim_win_get_buf(win)
            for _, w in ipairs(vim.fn.win_findbuf(buf)) do
                if w ~= win and vim.api.nvim_win_get_cursor(w)[1] == row then
                    vim.api.nvim_win_set_cursor(win, { row, col })
                    break
                end
            end
        end
        compile_utils.jump_to_error = compile_utils._jump_cursor_fix
    end

    local function compilation_height()
        local lines = vim.o.lines
        local max_height = math.max(1, lines - vim.o.cmdheight - 3)
        return math.min(max_height, math.max(15, math.floor(lines * 0.3)))
    end

    local function run_compile(args)
        vim.cmd('silent! wa')
        compile_mode.compile({ args = args, count = compilation_height(), smods = { silent = true } })
    end

    local function set_mkprg()
        local mp = vim.fn.input({
            prompt     = 'Compile command: ',
            default    = vim.g.compile_command or '',
            completion = 'shellcmdline',
        })
        if mp ~= nil and mp ~= '' then
            vim.g.compile_command = mp
            run_compile(mp)
        end
    end

    local function make_compile()
        if vim.g.compile_command ~= nil and vim.g.compile_command ~= '' then
            run_compile(vim.g.compile_command)
        else
            vim.cmd('silent! wa')
            compile_mode.compile({ count = compilation_height(), smods = { silent = true } })
        end
    end

    local function compilation_buffer_visible()
        local bufnr = vim.g.compilation_buffer
        return bufnr ~= nil and vim.api.nvim_buf_is_valid(bufnr) and #vim.fn.win_findbuf(bufnr) > 0
    end

    local function open_compilation_buffer()
        local bufnr = vim.g.compilation_buffer
        if bufnr == nil or not vim.api.nvim_buf_is_valid(bufnr) then
            vim.notify('No compilation buffer', vim.log.levels.WARN)
            return
        end
        local wins = vim.fn.win_findbuf(bufnr)
        if #wins > 0 then
            vim.api.nvim_set_current_win(wins[1])
            return
        end
        local curr_win = vim.api.nvim_get_current_win()
        vim.cmd('botright sbuffer ' .. bufnr)
        vim.api.nvim_win_set_height(0, compilation_height())
        vim.api.nvim_set_current_win(curr_win)
    end

    local function close_compilation_buffer()
        if compilation_buffer_visible() then
            compile_mode.close_buffer()
        end
    end

    local function toggle_compilation_buffer()
        if compilation_buffer_visible() then
            compile_mode.close_buffer()
        else
            open_compilation_buffer()
        end
    end

    close_compilation = close_compilation_buffer

    vim.keymap.set(compile_modes, '<leader>ms', set_mkprg, { desc = '[m]ake [s]et' })
    vim.keymap.set(compile_modes, '<leader>mm', make_compile, { desc = '[m]ake' })
    vim.keymap.set(compile_modes, '<leader>mt', toggle_compilation_buffer, { desc = '[m]ake [t]oggle window' })
    vim.keymap.set(compile_modes, '<leader>ee', function() compile_mode.first_error() end, { desc = 'go to first [e]rror' })
    vim.keymap.set(compile_modes, '<leader>en', function() compile_mode.next_error() end, { desc = 'go to [e]rror [n]ext' })
    vim.keymap.set(compile_modes, '<leader>ep', function() compile_mode.prev_error() end, { desc = 'go to [e]rror [p]rev' })
    vim.keymap.set(compile_modes, '<leader>eo', open_compilation_buffer, { desc = '[e]rrors [o]pen' })
    vim.keymap.set(compile_modes, '<leader>ec', close_compilation_buffer, { desc = '[e]rrors [c]lose' })
    vim.keymap.set(compile_modes, '<leader>et', toggle_compilation_buffer, { desc = '[e]rrors [t]oggle' })
else
    local has_make_away, make_away = pcall(require, 'make-away')

    local function set_mkprg()
        local mp = vim.fn.input({
            prompt     = 'Make command: ',
            default    = vim.o.makeprg,
            completion = 'shellcmdline',
        })
        if mp ~= nil and mp ~= '' then
            vim.o.makeprg = mp
        end
    end

    local make_and_qf_open_on_error
    if has_make_away then
        make_and_qf_open_on_error = make_away.make
        close_compilation = make_away.close
        vim.keymap.set(compile_modes, '<leader>mt', make_away.toggle, { desc = '[m]ake [t]oggle window' })
    else
        make_and_qf_open_on_error = function()
            local start_time = vim.loop.hrtime()
            local curr_win = vim.api.nvim_get_current_win()
            vim.cmd [[silent! wa | make | botright cwindow 20]]
            vim.api.nvim_set_current_win(curr_win)
            local elapsed    = (vim.loop.hrtime() - start_time) * 1e-6
            local elapsed_m  = math.floor(elapsed / 60000)
            local elapsed_s  = math.floor((elapsed % 60000) / 1000)
            local elapsed_ms = math.floor(elapsed % 1000)
            vim.notify(
                string.format('Compilation completed in: %02d:%02d.%03d', elapsed_m, elapsed_s, elapsed_ms),
                vim.log.levels.WARNING,
                {})
        end
    end

    local toggle_errors = function()
        local ewinid = vim.fn.getqflist({ winid = 0 }).winid
        if ewinid == 0 then
            vim.cmd [[botright copen | wincmd p]]
        else
            vim.cmd [[cclose]]
        end
    end

    vim.keymap.set(compile_modes, '<leader>ms', set_mkprg, { desc = '[m]ake [s]et' })
    vim.keymap.set(compile_modes, '<leader>mm', make_and_qf_open_on_error, { desc = '[m]ake [m]ake' })
    vim.keymap.set(compile_modes, '<leader>ee', vim.cmd.cc, { desc = 'go to first [e]rror' })
    vim.keymap.set(compile_modes, '<leader>en', vim.cmd.cn, { desc = 'go to [e]rror [n]ext' })
    vim.keymap.set(compile_modes, '<leader>ep', vim.cmd.cp, { desc = 'go to [e]rror [p]rev' })
    vim.keymap.set(compile_modes, '<leader>eo', [[<cmd>botright copen 30 | wincmd p<CR>]], { desc = '[e]rrors [o]pen' })
    vim.keymap.set(compile_modes, '<leader>ec', vim.cmd.cclose, { desc = '[e]rrors [c]lose' })
    vim.keymap.set(compile_modes, '<leader>et', toggle_errors, { desc = '[e]rrors [t]oggle' })
end

-- Close every error window of the current tab: quickfix, loc lists, and the
-- compilation window.
local close_all_errors = function()
    for _, winnr in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
        local bufnr = vim.api.nvim_win_get_buf(winnr)
        if vim.bo[bufnr].buftype == 'quickfix' then
            -- Fails when it is the last window of the tab, nothing to do then
            pcall(vim.api.nvim_win_close, winnr, true)
        end
    end
    close_compilation()
end

-- Requires the terminal to forward S-Esc: kitty does it natively, tmux needs
-- 'extended-keys on' and the 'extkeys' terminal feature (see .tmux.conf)
vim.keymap.set(compile_modes, '<S-Esc>', close_all_errors, { desc = '[e]rrors close (quickfix, loclist, compilation)' })


-- ===============================================
-- Lazygit
-- ===============================================

local lazygit = {
    buf = nil,
    win = nil,
    job = nil,
}

local function lazygit_job_running()
    if lazygit.job == nil then
        return false
    end
    return vim.fn.jobwait({ lazygit.job }, 0)[1] == -1
end

local function lazygit_reset_state()
    lazygit.buf = nil
    lazygit.win = nil
    lazygit.job = nil
end

local function lazygit_close_window()
    if lazygit.win ~= nil and vim.api.nvim_win_is_valid(lazygit.win) then
        vim.api.nvim_win_close(lazygit.win, true)
    end
    lazygit.win = nil
end

local function lazygit_kill()
    lazygit_close_window()

    if lazygit_job_running() then
        vim.fn.jobstop(lazygit.job)
    end

    if lazygit.buf ~= nil and vim.api.nvim_buf_is_valid(lazygit.buf) then
        vim.api.nvim_buf_delete(lazygit.buf, { force = true })
    end

    lazygit_reset_state()
end

local function lazygit_open_float(buf)
    local width = math.floor(vim.o.columns * 0.9)
    local height = math.floor(vim.o.lines * 0.9)
    local row = math.floor((vim.o.lines - height) / 2)
    local col = math.floor((vim.o.columns - width) / 2)

    lazygit.win = vim.api.nvim_open_win(buf, true, {
        relative = 'editor',
        width = width,
        height = height,
        row = row,
        col = col,
        style = 'minimal',
        border = 'rounded',
    })

    vim.keymap.set('n', 'q', lazygit_kill, { buffer = buf, silent = true, nowait = true })
end

local function lazygit_toggle()
    if vim.fn.executable('lazygit') == 0 then
        vim.notify('lazygit is not installed or not in $PATH', vim.log.levels.ERROR)
        return
    end

    if lazygit.win ~= nil and vim.api.nvim_win_is_valid(lazygit.win) then
        lazygit_close_window()
        return
    end

    if lazygit.buf ~= nil and vim.api.nvim_buf_is_valid(lazygit.buf) and lazygit_job_running() then
        lazygit_open_float(lazygit.buf)
        vim.cmd.startinsert()
        return
    end

    lazygit.buf = vim.api.nvim_create_buf(false, true)
    vim.bo[lazygit.buf].bufhidden = 'hide'
    vim.bo[lazygit.buf].filetype = 'lazygit'

    lazygit_open_float(lazygit.buf)
    lazygit.job = vim.fn.termopen('lazygit', {
        on_exit = function()
            vim.schedule(function()
                lazygit_kill()
            end)
        end,
    })
    vim.cmd.startinsert()
end

vim.keymap.set('n', '<leader>tl', lazygit_toggle, { desc = '[t]oggle [l]azygit' })
