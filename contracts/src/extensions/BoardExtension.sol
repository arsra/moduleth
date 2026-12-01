// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IModuleExtension} from "../interfaces/IModuleExtension.sol";

interface IOwnedApp {
    function owner() external view returns (address);
}

/// @title BoardExtension — Isolated stateful announcements / bulletin board for official/board
contract BoardExtension is IModuleExtension {
    enum PostingPolicy {
        OwnerOnly,
        Anyone
    }

    struct Post {
        uint256 id;
        address author;
        uint64 createdAt;
        bool pinned;
        string content;
    }

    struct AppBoard {
        bool installed;
        PostingPolicy policy;
    }

    mapping(address app => AppBoard) public boards;
    mapping(address app => Post[]) internal _posts;

    event BoardConfigured(address indexed app, PostingPolicy policy);
    event BoardUninstalled(address indexed app);
    event PostCreated(
        address indexed app,
        uint256 indexed postId,
        address indexed author,
        bool pinned,
        string content,
        uint64 createdAt
    );

    error BoardNotInstalled(address app);
    error UnauthorizedPoster(address app, address caller);
    error EmptyPost();
    error PostTooLong();

    function onInstall(bytes calldata initData) external override {
        PostingPolicy policy = initData.length > 0
            ? abi.decode(initData, (PostingPolicy))
            : PostingPolicy.OwnerOnly;
        boards[msg.sender] = AppBoard({installed: true, policy: policy});
        emit BoardConfigured(msg.sender, policy);
    }

    function onConfigure(bytes calldata configData) external override {
        if (!boards[msg.sender].installed) {
            boards[msg.sender].installed = true;
        }
        if (configData.length > 0) {
            PostingPolicy policy = abi.decode(configData, (PostingPolicy));
            boards[msg.sender].policy = policy;
            emit BoardConfigured(msg.sender, policy);
        }
    }

    function onUninstall() external override {
        boards[msg.sender].installed = false;
        emit BoardUninstalled(msg.sender);
    }

    function createPost(address app, string calldata content, bool pinned) external returns (uint256 postId) {
        AppBoard memory board = boards[app];
        if (!board.installed) revert BoardNotInstalled(app);

        bytes calldata raw = bytes(content);
        if (raw.length == 0) revert EmptyPost();
        if (raw.length > 4096) revert PostTooLong();

        address appOwner = IOwnedApp(app).owner();
        bool isAppOwner = (msg.sender == appOwner);
        if (board.policy == PostingPolicy.OwnerOnly && !isAppOwner) {
            revert UnauthorizedPoster(app, msg.sender);
        }

        bool finalPinned = pinned && isAppOwner;
        postId = _posts[app].length;
        uint64 ts = uint64(block.timestamp);
        _posts[app].push(
            Post({
                id: postId,
                author: msg.sender,
                createdAt: ts,
                pinned: finalPinned,
                content: content
            })
        );
        emit PostCreated(app, postId, msg.sender, finalPinned, content, ts);
    }

    function postCount(address app) external view returns (uint256) {
        return _posts[app].length;
    }

    function getPosts(
        address app,
        uint256 offset,
        uint256 limit
    ) external view returns (Post[] memory out) {
        uint256 total = _posts[app].length;
        if (offset >= total || limit == 0) {
            return new Post[](0);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        out = new Post[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            out[i - offset] = _posts[app][i];
        }
    }
}
