// Public MCP schemas only; no data or credentials. Kept in sync with the server.
export const PRIVATE_MARKETS_TOOLS = [
  {
    "name": "market_coverage",
    "description": "核对最近每日采集范围、成功/失败与覆盖缺口；成功不代表全部历史连续。",
    "inputSchema": {
      "properties": {},
      "title": "market_coverageArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "market_coverageDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "market_datasets",
    "description": "分页发现全部已入库业务数据集：创投、并购、一级市场、港美股、F9 财务估值及原始归档。按 next_offset 继续。count 是历史存储行数，不是事件数。",
    "inputSchema": {
      "properties": {
        "keyword": {
          "default": "",
          "maxLength": 100,
          "title": "Keyword",
          "type": "string"
        },
        "offset": {
          "default": 0,
          "minimum": 0,
          "title": "Offset",
          "type": "integer"
        },
        "limit": {
          "default": 50,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "title": "market_datasetsArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "market_datasetsDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "market_schema",
    "description": "返回 Cata Private Markets 中文字段、日期口径、原始单位和显示换算。未知字段/单位不猜测。",
    "inputSchema": {
      "properties": {
        "dataset": {
          "maxLength": 128,
          "title": "Dataset",
          "type": "string"
        }
      },
      "required": [
        "dataset"
      ],
      "title": "market_schemaArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "market_schemaDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "vc_search",
    "description": "筛选创投融资、公司融资历史及投资机构案例；日期为获投时间 finDate，金额为原币种元。投资方为文本匹配候选；一条融资可能存在多个版本。",
    "inputSchema": {
      "properties": {
        "company": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Company"
        },
        "company_id": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Company Id"
        },
        "investor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Investor"
        },
        "industry": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Industry"
        },
        "province": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Province"
        },
        "round": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Round"
        },
        "start": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Start"
        },
        "end": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "End"
        },
        "cursor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Cursor"
        },
        "limit": {
          "default": 30,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        },
        "order": {
          "default": "stored_desc",
          "enum": [
            "stored_desc",
            "date_desc"
          ],
          "title": "Order",
          "type": "string"
        }
      },
      "title": "vc_searchArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "vc_searchDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "primary_market_search",
    "description": "查询 IPO 申报、再融资、辅导备案。日期依次为最新公告日、更新日、公告日期；不同快照不能重复计数。",
    "inputSchema": {
      "properties": {
        "topic": {
          "default": "ipo",
          "enum": [
            "ipo",
            "refinancing",
            "tutoring"
          ],
          "title": "Topic",
          "type": "string"
        },
        "company": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Company"
        },
        "status": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Status"
        },
        "sponsor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Sponsor"
        },
        "start": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Start"
        },
        "end": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "End"
        },
        "cursor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Cursor"
        },
        "limit": {
          "default": 30,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "title": "primary_market_searchArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "primary_market_searchDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "ma_search",
    "description": "搜索并购事件 M&A events、股权转让与资产重组。company 跨买卖双方、简称、标的和事件名称匹配候选；industry 为标的行业，status 为最新进度。日期默认最新公告日，可选首次公告日或交易日；三者不可混用。用 EVENT_INNER_CODE 查 ma_event_details；金额遵循返回字段单位，不能默认是元。",
    "inputSchema": {
      "properties": {
        "company": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Company"
        },
        "buyer": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Buyer"
        },
        "seller": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Seller"
        },
        "target": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Target"
        },
        "industry": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Industry"
        },
        "status": {
          "anyOf": [
            {
              "maxLength": 500,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Status"
        },
        "event_id": {
          "anyOf": [
            {
              "maxLength": 128,
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Event Id"
        },
        "date_basis": {
          "default": "latest_notice",
          "enum": [
            "latest_notice",
            "first_notice",
            "trade"
          ],
          "title": "Date Basis",
          "type": "string"
        },
        "start": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Start"
        },
        "end": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "End"
        },
        "cursor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Cursor"
        },
        "limit": {
          "default": 30,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "title": "ma_searchArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "ma_searchDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "ma_event_details",
    "description": "按 ma_search 返回的 EVENT_INNER_CODE 查询并购详情：overview 事件概况、parties 参与方、targets 交易标的及估值、process 进程与公告链接、financial 标的财务、agency 中介机构、documents 该事件的归档文档关联。每次一个分区，保留分页；空分区不证明不存在。用 _cata_private_markets_ref 调 related_records 追溯来源，正文按 document_id 查询文档表。",
    "inputSchema": {
      "properties": {
        "event_id": {
          "maxLength": 128,
          "minLength": 1,
          "title": "Event Id",
          "type": "string"
        },
        "section": {
          "default": "overview",
          "enum": [
            "overview",
            "parties",
            "targets",
            "process",
            "financial",
            "agency",
            "documents"
          ],
          "title": "Section",
          "type": "string"
        },
        "cursor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Cursor"
        },
        "limit": {
          "default": 30,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        }
      },
      "required": [
        "event_id"
      ],
      "title": "ma_event_detailsArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "ma_event_detailsDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "market_query",
    "description": "已注册数据集的只读筛选分页；先查 schema，不接受 SQL。filters 为 AND，any_filters 为括号内 OR，两组 AND。可用于公司关联和已归档正文。",
    "inputSchema": {
      "$defs": {
        "Filter": {
          "additionalProperties": false,
          "properties": {
            "field": {
              "maxLength": 128,
              "title": "Field",
              "type": "string"
            },
            "op": {
              "enum": [
                "eq",
                "contains",
                "gte",
                "lte",
                "empty",
                "member"
              ],
              "title": "Op",
              "type": "string"
            },
            "value": {
              "default": "",
              "maxLength": 500,
              "title": "Value",
              "type": "string"
            }
          },
          "required": [
            "field",
            "op"
          ],
          "title": "Filter",
          "type": "object"
        }
      },
      "properties": {
        "dataset": {
          "maxLength": 128,
          "title": "Dataset",
          "type": "string"
        },
        "filters": {
          "default": [],
          "items": {
            "$ref": "#/$defs/Filter"
          },
          "maxItems": 20,
          "title": "Filters",
          "type": "array"
        },
        "any_filters": {
          "default": [],
          "items": {
            "$ref": "#/$defs/Filter"
          },
          "maxItems": 20,
          "title": "Any Filters",
          "type": "array"
        },
        "date_field": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Date Field"
        },
        "start": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Start"
        },
        "end": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "End"
        },
        "cursor": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ],
          "default": null,
          "title": "Cursor"
        },
        "limit": {
          "default": 30,
          "maximum": 100,
          "minimum": 1,
          "title": "Limit",
          "type": "integer"
        },
        "fields": {
          "default": [],
          "items": {
            "type": "string"
          },
          "maxItems": 120,
          "title": "Fields",
          "type": "array"
        },
        "order": {
          "default": "stored_desc",
          "enum": [
            "stored_desc",
            "date_desc"
          ],
          "title": "Order",
          "type": "string"
        }
      },
      "required": [
        "dataset"
      ],
      "title": "market_queryArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "market_queryDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "company_search",
    "description": "按公司名或编号找候选主体；同名不自动合并。",
    "inputSchema": {
      "properties": {
        "query": {
          "maxLength": 100,
          "minLength": 2,
          "title": "Query",
          "type": "string"
        }
      },
      "required": [
        "query"
      ],
      "title": "company_searchArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "company_searchDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "company_profile",
    "description": "按已确认主体编号返回跨表证据、可查询条件和公告；索引日期不等于数据日期。",
    "inputSchema": {
      "properties": {
        "entity_id": {
          "maxLength": 150,
          "title": "Entity Id",
          "type": "string"
        }
      },
      "required": [
        "entity_id"
      ],
      "title": "company_profileArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "company_profileDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "related_records",
    "description": "用查询结果 _cata_private_markets_ref 查看主从明细和公告。记录发生变化时须重新查询，不猜关联键。",
    "inputSchema": {
      "properties": {
        "record_ref": {
          "maxLength": 16000,
          "title": "Record Ref",
          "type": "string"
        }
      },
      "required": [
        "record_ref"
      ],
      "title": "related_recordsArguments",
      "type": "object"
    },
    "outputSchema": {
      "additionalProperties": true,
      "title": "related_recordsDictOutput",
      "type": "object"
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  }
];
