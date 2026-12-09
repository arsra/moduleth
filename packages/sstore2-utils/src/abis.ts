export const erc5219Abi = [
  {
    type: "function",
    name: "resolveMode",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "request",
    stateMutability: "view",
    inputs: [
      { name: "resource", type: "string[]" },
      {
        name: "params",
        type: "tuple[]",
        components: [
          { name: "key", type: "string" },
          { name: "value", type: "string" },
        ],
      },
    ],
    outputs: [
      { name: "statusCode", type: "uint16" },
      { name: "body", type: "string" },
      {
        name: "headers",
        type: "tuple[]",
        components: [
          { name: "key", type: "string" },
          { name: "value", type: "string" },
        ],
      },
    ],
  },
] as const;

export const erc8244Abi = [
  {
    type: "function",
    name: "html",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

export const moduleRegistryAbi = [
  {
    type: "function",
    name: "computeModuleId",
    stateMutability: "pure",
    inputs: [
      { name: "namespace", type: "string" },
      { name: "slug", type: "string" },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "latestVersion",
    stateMutability: "view",
    inputs: [{ name: "moduleId", type: "bytes32" }],
    outputs: [{ name: "", type: "uint32" }],
  },
  {
    type: "function",
    name: "publishModule",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "input",
        type: "tuple",
        components: [
          { name: "namespace", type: "string" },
          { name: "slug", type: "string" },
          { name: "kind", type: "uint8" },
          { name: "label", type: "string" },
          { name: "entrySpecifier", type: "string" },
          { name: "manifestPointers", type: "address[]" },
          { name: "provides", type: "bytes32[]" },
          { name: "requires", type: "bytes32[]" },
          { name: "extension", type: "address" },
          {
            name: "assets",
            type: "tuple[]",
            components: [
              { name: "routePath", type: "string" },
              { name: "pointers", type: "address[]" },
              { name: "contentType", type: "string" },
              { name: "gzipped", type: "bool" },
            ],
          },
          {
            name: "imports",
            type: "tuple[]",
            components: [
              { name: "specifier", type: "string" },
              { name: "routePath", type: "string" },
            ],
          },
        ],
      },
    ],
    outputs: [
      { name: "moduleId", type: "bytes32" },
      { name: "version", type: "uint32" },
    ],
  },
  {
    type: "function",
    name: "getModuleSummaries",
    stateMutability: "view",
    inputs: [
      { name: "offset", type: "uint256" },
      { name: "limit", type: "uint256" },
    ],
    outputs: [
      {
        name: "out",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "namespace", type: "string" },
          { name: "slug", type: "string" },
          { name: "label", type: "string" },
          { name: "latestKind", type: "uint8" },
          { name: "latestVersion", type: "uint32" },
          { name: "official", type: "bool" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getModuleVersion",
    stateMutability: "view",
    inputs: [
      { name: "moduleId", type: "bytes32" },
      { name: "version", type: "uint32" },
    ],
    outputs: [
      {
        name: "record",
        type: "tuple",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
          { name: "namespace", type: "string" },
          { name: "slug", type: "string" },
          { name: "kind", type: "uint8" },
          { name: "label", type: "string" },
          { name: "entrySpecifier", type: "string" },
          { name: "manifestPointers", type: "address[]" },
          { name: "provides", type: "bytes32[]" },
          { name: "requires", type: "bytes32[]" },
          { name: "extension", type: "address" },
          { name: "official", type: "bool" },
          { name: "publisher", type: "address" },
          { name: "publishedAt", type: "uint64" },
          {
            name: "assets",
            type: "tuple[]",
            components: [
              { name: "routePath", type: "string" },
              { name: "pointers", type: "address[]" },
              { name: "contentType", type: "string" },
              { name: "gzipped", type: "bool" },
            ],
          },
          {
            name: "imports",
            type: "tuple[]",
            components: [
              { name: "specifier", type: "string" },
              { name: "routePath", type: "string" },
            ],
          },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "validateComposition",
    stateMutability: "view",
    inputs: [
      {
        name: "modules",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
        ],
      },
    ],
    outputs: [
      {
        name: "records",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
          { name: "namespace", type: "string" },
          { name: "slug", type: "string" },
          { name: "kind", type: "uint8" },
          { name: "label", type: "string" },
          { name: "entrySpecifier", type: "string" },
          { name: "manifestPointers", type: "address[]" },
          { name: "provides", type: "bytes32[]" },
          { name: "requires", type: "bytes32[]" },
          { name: "extension", type: "address" },
          { name: "official", type: "bool" },
          { name: "publisher", type: "address" },
          { name: "publishedAt", type: "uint64" },
          {
            name: "assets",
            type: "tuple[]",
            components: [
              { name: "routePath", type: "string" },
              { name: "pointers", type: "address[]" },
              { name: "contentType", type: "string" },
              { name: "gzipped", type: "bool" },
            ],
          },
          {
            name: "imports",
            type: "tuple[]",
            components: [
              { name: "specifier", type: "string" },
              { name: "routePath", type: "string" },
            ],
          },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "readModuleManifest",
    stateMutability: "view",
    inputs: [
      { name: "moduleId", type: "bytes32" },
      { name: "version", type: "uint32" },
    ],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

export const modulethFactoryAbi = [
  ...erc5219Abi,
  ...erc8244Abi,
  {
    type: "function",
    name: "createTemplate",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "input",
        type: "tuple",
        components: [
          { name: "slug", type: "string" },
          { name: "title", type: "string" },
          { name: "description", type: "string" },
          {
            name: "baseModules",
            type: "tuple[]",
            components: [
              { name: "moduleId", type: "bytes32" },
              { name: "version", type: "uint32" },
            ],
          },
          {
            name: "defaultConfigs",
            type: "tuple[]",
            components: [
              { name: "moduleId", type: "bytes32" },
              { name: "configJson", type: "string" },
              { name: "extensionData", type: "bytes" },
            ],
          },
        ],
      },
    ],
    outputs: [{ name: "templateId", type: "uint256" }],
  },
  {
    type: "function",
    name: "predictAppAddress",
    stateMutability: "view",
    inputs: [
      { name: "creator", type: "address" },
      { name: "salt", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "createApp",
    stateMutability: "nonpayable",
    inputs: [
      { name: "templateId", type: "uint256" },
      { name: "title", type: "string" },
      {
        name: "extraModules",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
        ],
      },
      {
        name: "configOverrides",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "configJson", type: "string" },
          { name: "extensionData", type: "bytes" },
        ],
      },
      { name: "salt", type: "bytes32" },
      { name: "freezeOnCreate", type: "bool" },
    ],
    outputs: [{ name: "app", type: "address" }],
  },
  {
    type: "function",
    name: "createCustomApp",
    stateMutability: "nonpayable",
    inputs: [
      { name: "title", type: "string" },
      {
        name: "modules",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
        ],
      },
      {
        name: "configs",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "configJson", type: "string" },
          { name: "extensionData", type: "bytes" },
        ],
      },
      { name: "salt", type: "bytes32" },
      { name: "freezeOnCreate", type: "bool" },
    ],
    outputs: [{ name: "app", type: "address" }],
  },
  {
    type: "function",
    name: "totalApps",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "getApps",
    stateMutability: "view",
    inputs: [
      { name: "offset", type: "uint256" },
      { name: "limit", type: "uint256" },
    ],
    outputs: [
      {
        name: "out",
        type: "tuple[]",
        components: [
          { name: "app", type: "address" },
          { name: "creator", type: "address" },
          { name: "templateId", type: "uint256" },
          { name: "initialTitle", type: "string" },
          { name: "createdAt", type: "uint64" },
          { name: "frozenAtCreation", type: "bool" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getTemplates",
    stateMutability: "view",
    inputs: [
      { name: "offset", type: "uint256" },
      { name: "limit", type: "uint256" },
    ],
    outputs: [
      {
        name: "out",
        type: "tuple[]",
        components: [
          { name: "templateId", type: "uint256" },
          { name: "slug", type: "string" },
          { name: "title", type: "string" },
          { name: "description", type: "string" },
          { name: "creator", type: "address" },
          { name: "official", type: "bool" },
          { name: "createdAt", type: "uint64" },
          {
            name: "baseModules",
            type: "tuple[]",
            components: [
              { name: "moduleId", type: "bytes32" },
              { name: "version", type: "uint32" },
            ],
          },
          {
            name: "defaultConfigs",
            type: "tuple[]",
            components: [
              { name: "moduleId", type: "bytes32" },
              { name: "configJson", type: "string" },
              { name: "extensionData", type: "bytes" },
            ],
          },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "totalTemplates",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "setLaunchpadAssets",
    stateMutability: "nonpayable",
    inputs: [
      { name: "indexPointers", type: "address[]" },
      { name: "indexGzipped", type: "bool" },
      {
        name: "assets",
        type: "tuple[]",
        components: [
          { name: "routePath", type: "string" },
          { name: "pointers", type: "address[]" },
          { name: "contentType", type: "string" },
          { name: "gzipped", type: "bool" },
        ],
      },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "getLaunchpadIndexPointers",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address[]" }],
  },
  {
    type: "error",
    name: "ModuleNotInTemplate",
    inputs: [{ name: "moduleId", type: "bytes32" }],
  },
] as const;

export const modulethAppAbi = [
  ...erc5219Abi,
  ...erc8244Abi,
  {
    type: "function",
    name: "rawAsset",
    stateMutability: "view",
    inputs: [{ name: "routePath", type: "string" }],
    outputs: [{ name: "", type: "bytes" }],
  },
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "frozen",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "appTitle",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "moduleConfigs",
    stateMutability: "view",
    inputs: [{ name: "moduleId", type: "bytes32" }],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "setTitle",
    stateMutability: "nonpayable",
    inputs: [{ name: "newTitle", type: "string" }],
    outputs: [],
  },
  {
    type: "function",
    name: "transferOwnership",
    stateMutability: "nonpayable",
    inputs: [{ name: "newOwner", type: "address" }],
    outputs: [],
  },
  {
    type: "function",
    name: "getActiveModules",
    stateMutability: "view",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "setModules",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "nextModules",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "version", type: "uint32" },
        ],
      },
      {
        name: "configs",
        type: "tuple[]",
        components: [
          { name: "moduleId", type: "bytes32" },
          { name: "configJson", type: "string" },
          { name: "extensionData", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "setModuleConfig",
    stateMutability: "nonpayable",
    inputs: [
      { name: "moduleId", type: "bytes32" },
      { name: "configJson", type: "string" },
      { name: "extensionData", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "freeze",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "renounceAndFreeze",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "MAX_TITLE_LENGTH",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "error",
    name: "TitleTooLong",
    inputs: [{ name: "length", type: "uint256" }],
  },
  {
    type: "error",
    name: "ModuleNotInstalled",
    inputs: [{ name: "moduleId", type: "bytes32" }],
  },
] as const;

export const boardExtensionAbi = [
  {
    type: "function",
    name: "onInstall",
    stateMutability: "nonpayable",
    inputs: [{ name: "initData", type: "bytes" }],
    outputs: [],
  },
  {
    type: "function",
    name: "onConfigure",
    stateMutability: "nonpayable",
    inputs: [{ name: "configData", type: "bytes" }],
    outputs: [],
  },
  {
    type: "function",
    name: "onUninstall",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "boards",
    stateMutability: "view",
    inputs: [{ name: "app", type: "address" }],
    outputs: [
      { name: "installed", type: "bool" },
      { name: "policy", type: "uint8" },
    ],
  },
  {
    type: "function",
    name: "postCount",
    stateMutability: "view",
    inputs: [{ name: "app", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "getPosts",
    stateMutability: "view",
    inputs: [
      { name: "app", type: "address" },
      { name: "offset", type: "uint256" },
      { name: "limit", type: "uint256" },
    ],
    outputs: [
      {
        name: "out",
        type: "tuple[]",
        components: [
          { name: "id", type: "uint256" },
          { name: "author", type: "address" },
          { name: "createdAt", type: "uint64" },
          { name: "pinned", type: "bool" },
          { name: "content", type: "string" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "createPost",
    stateMutability: "nonpayable",
    inputs: [
      { name: "app", type: "address" },
      { name: "content", type: "string" },
      { name: "pinned", type: "bool" },
    ],
    outputs: [{ name: "postId", type: "uint256" }],
  },
  {
    type: "event",
    name: "BoardConfigured",
    inputs: [
      { name: "app", type: "address", indexed: true },
      { name: "policy", type: "uint8", indexed: false },
    ],
  },
  {
    type: "event",
    name: "BoardUninstalled",
    inputs: [{ name: "app", type: "address", indexed: true }],
  },
  {
    type: "event",
    name: "PostCreated",
    inputs: [
      { name: "app", type: "address", indexed: true },
      { name: "postId", type: "uint256", indexed: true },
      { name: "author", type: "address", indexed: true },
      { name: "pinned", type: "bool", indexed: false },
      { name: "content", type: "string", indexed: false },
      { name: "createdAt", type: "uint64", indexed: false },
    ],
  },
  {
    type: "error",
    name: "BoardNotInstalled",
    inputs: [{ name: "app", type: "address" }],
  },
  {
    type: "error",
    name: "UnauthorizedPoster",
    inputs: [
      { name: "app", type: "address" },
      { name: "caller", type: "address" },
    ],
  },
  {
    type: "error",
    name: "EmptyPost",
    inputs: [],
  },
  {
    type: "error",
    name: "PostTooLong",
    inputs: [],
  },
] as const;
