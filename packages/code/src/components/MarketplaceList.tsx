import React from "react";
import { Box, Text } from "ink";
import { KnownMarketplace } from "wave-agent-sdk";

interface MarketplaceListProps {
  marketplaces: KnownMarketplace[];
  selectedIndex: number;
}

export const MarketplaceList: React.FC<MarketplaceListProps> = ({
  marketplaces,
  selectedIndex,
}) => {
  if (marketplaces.length === 0) {
    return (
      <Box padding={1} flexDirection="column">
        <Text dimColor>No marketplaces registered.</Text>
        {/* 空态不留一句「什么都没有」就走：加市场这条路的入口在前面（Press 'a'），
            而它需要的东西是 git —— 先说清，省得用户敲完来源才发现环境缺件
            （spec ecosystem/plugin.md「git 不可用时说清市场为什么用不了」场景 3）。
            这里不预检 git：装上与否都由添加时那条失败信息给答案。 */}
        <Text dimColor>Adding a marketplace requires git.</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {marketplaces.map((marketplace, index) => {
        const isSelected = index === selectedIndex;
        const sourceStr =
          marketplace.source.source === "directory"
            ? marketplace.source.path
            : marketplace.source.source === "github"
              ? marketplace.source.repo
              : marketplace.source.url;

        return (
          <Box key={marketplace.name} flexDirection="column" marginBottom={1}>
            <Box>
              <Text color={isSelected ? "cyan" : undefined}>
                {isSelected ? "> " : "  "}
                <Text bold>{marketplace.name}</Text>
                {marketplace.isBuiltin && (
                  <Text color="yellow"> [Built-in]</Text>
                )}
                {marketplace.declaredScope &&
                  marketplace.declaredScope !== "builtin" && (
                    <Text color="magenta"> [{marketplace.declaredScope}]</Text>
                  )}
              </Text>
            </Box>
            <Box marginLeft={4} flexDirection="column">
              <Text dimColor>Source: {sourceStr}</Text>
              {marketplace.lastUpdated && (
                <Text dimColor>
                  Last updated:{" "}
                  {new Date(marketplace.lastUpdated).toLocaleString()}
                </Text>
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
};
