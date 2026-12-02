return {
  "folke/snacks.nvim",
  opts = {
    picker = {
      win = {
        input = {
          keys = {
            ["<a-w>"] = false,
            ["<c-l>"] = { "cycle_win", mode = { "i", "n" } },
          },
        },
        list = {
          keys = {
            ["<a-w>"] = false,
            ["<c-l>"] = "cycle_win",
          },
        },
        preview = {
          keys = {
            ["<a-w>"] = false,
            ["<c-l>"] = "cycle_win",
          },
        },
      },
    },
  },
}
