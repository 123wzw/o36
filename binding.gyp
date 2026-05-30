{
  "targets": [
    {
      "target_name": "sequence_decoder",
      "sources": [ "src/native/sequence_decoder.cpp" ],
      "include_dirs": [
        "<!@node -p \"require('node-addon-api').include_dir\")"
      ],
      "dependencies": [
        "<!@node -p \"require('node-addon-api').gyp\")"
      ],
      "cflags!": ["-fno-exceptions"],
      "cflags_cc!": ["-fno-exceptions"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1
        }
      },
      "conditions": [
        ["OS=='win'", {
          "libraries": ["ws2_32.lib"]
        }]
      ]
    }
  ]
}
